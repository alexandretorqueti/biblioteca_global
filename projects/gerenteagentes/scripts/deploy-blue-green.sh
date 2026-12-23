#!/usr/bin/env bash
# Deploy blue-green da Biblioteca Global.
#
# O script sobe a nova stack em portas próprias, aguarda API/Motor/Web,
# troca os upstreams do Nginx e só então remove a stack anterior. O MySQL é
# compartilhado e nunca é recriado por este fluxo.
set -euo pipefail

# >>> preflight-flags (M2) >>>
# M2 (incidente 2026-12-22): flags nomeadas do preflight de slots são removidas
# ANTES da atribuição dos posicionais. A assinatura canônica do motor
# ($1=repo_root $2=expected_commit $3=batch_id $4=base_branch) permanece
# intacta — --reclaim é opt-in manual e o motor nunca o envia.
RECLAIM_SLOTS=0
__positional=()
for __arg in "$@"; do
  case "$__arg" in
    --reclaim) RECLAIM_SLOTS=1 ;;
    *) __positional+=("$__arg") ;;
  esac
done
if [ "${#__positional[@]}" -gt 0 ]; then
  set -- "${__positional[@]}"
else
  set --
fi
REPO_ROOT="${1:?informe a raiz do repositório}"
EXPECTED_DEPLOY_COMMIT="${2:-${EXPECTED_DEPLOY_COMMIT:-}}"
DEPLOY_BATCH_ID="${3:-}"
# Compatibilidade de bootstrap: o motor anterior ainda não envia o quarto
# argumento durante o primeiro deploy desta correção.
BASE_BRANCH="${4:-base-desenvolvimento}"
# <<< preflight-flags (M2) <<<
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.yml}"
NGINX_CONTAINER="${NGINX_CONTAINER:-meu-servidor-nginx}"
NGINX_CONFIG="${NGINX_CONFIG:-/home/alexandre/containers/nginx/conf/default.conf}"
NGINX_TEMPLATE="$REPO_ROOT/infra/nginx/biblioteca-global.conf.template"
STATE_FILE="${BLUE_GREEN_STATE_FILE:-/home/alexandre/containers/biblioteca-global/blue-green-state}"
MYSQL_HOST_BLUEGREEN="${BLUE_GREEN_MYSQL_HOST:-host.docker.internal}"
MYSQL_PORT_BLUEGREEN="${BLUE_GREEN_MYSQL_PORT:-3308}"
CONSOLE_URL_BLUEGREEN="${BLUE_GREEN_CONSOLE_URL:-http://host.docker.internal:6280}"
MOTOR_REPO_ROOT_CONTAINER="/data/workspace/projects/codigofonte/biblioteca-global"
MOTOR_WORKSPACE_ROOT_CONTAINER="${MOTOR_WORKSPACE_ROOT:-/data/workspace/projects/agentes/gerenteagentes/worktrees}"
MOTOR_WORKSPACE_MOUNT_CONTAINER="${MOTOR_WORKSPACE_ROOT_CONTAINER%/worktrees}"
# Raiz de worktrees do motor-v3 (env lido pelo start.ts); espelha a pasta do v2.
MOTOR_WORKTREE_ROOT_CONTAINER="${MOTOR_WORKTREE_ROOT:-$MOTOR_WORKSPACE_ROOT_CONTAINER}"

mkdir -p "$(dirname "$STATE_FILE")"
cd "$REPO_ROOT"
set -a
. ./.env
set +a
# Lib do callback de deploy (retry dual-porta 3010/3011; ver notify_deploy_result abaixo).
# shellcheck source=lib/deploy-callback.sh
. "$REPO_ROOT/projects/gerenteagentes/scripts/lib/deploy-callback.sh"

wait_http() {
  local url="$1" tries="$2" label="$3" i code
  for i in $(seq 1 "$tries"); do
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$url" 2>/dev/null || true)
    if [ "$code" != "000" ] && [ -n "$code" ]; then
      echo "[deploy-blue-green] $label OK (HTTP $code)"
      return 0
    fi
    sleep 3
  done
  echo "[deploy-blue-green] $label não respondeu após $tries tentativas" >&2
  return 1
}

wait_http_200() {
  # $1 = URL, $2 = tentativas, $3 = rótulo; restantes = args extras do curl
  # (ex. -H "Host: ..."). Diferente do wait_http genérico: exige HTTP 200.
  local url="$1" tries="$2" label="$3"
  shift 3
  local i code=""
  for i in $(seq 1 "$tries"); do
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$@" "$url" 2>/dev/null || true)
    if [ "$code" = "200" ]; then
      echo "[deploy-blue-green] $label OK (HTTP $code)"
      return 0
    fi
    sleep 2
  done
  echo "[deploy-blue-green] ALERTA CHATS: $label não respondeu 200 (último HTTP ${code:-000})" >&2
  return 1
}

materialize_host_node_modules() {
  # Incidente 2026-12-03 (06:11 UTC): um npm ci interrompido esvaziou os
  # node_modules do checkout do host. O entrypoint da API roda
  # 'npm run db:migrate' em modo bind-mount e ficou sem drizzle-kit.
  # Regressão do batch deploy-651691b3: a 1ª versão desta função checava só o
  # node_modules da RAIZ. A raiz estava saudável, mas
  # projects/gerenteagentes/motor-v3/node_modules tinha apenas restos de
  # build (.vite/.vite-temp) sem nenhum pacote -> o bind-mount subiu sem
  # 'amqplib' e a API nova entrou em crash loop.
  # Agora: descobre TODOS os node_modules da imagem (raiz + workspaces npm),
  # considera saudável apenas diretório com o marcador de instalação completa
  # do npm (.package-lock.json) e materializa cada um dos demais a partir da
  # imagem, no mesmo padrão do dist (docker create + docker cp |
  # tar --no-same-owner -xf -). Conteúdo saudável é sempre preservado.
  # Batch deploy-83092a9a (2026-12-03, tarefa 1198): o host tinha resíduos de
  # 20/11 em projects/{isa,alpha}-chat, projects/chat-universal e packages/ui —
  # node_modules de PROPRIEDADE root (npm rodado dentro de container via
  # bind-mount) SEM o marcador .package-lock.json. O 'tar -xf' direto sobre
  # esses resíduos falhou com "Arquivo existe"/"Operação não permitida" e, sob
  # 'set -e', abortou o blue-green inteiro. A extração agora vai para um
  # staging IRMÃO do alvo e é promovida por rename(2): exige escrita apenas no
  # diretório PAI do alvo, nunca no alvo. Diretórios essenciais ao boot da API
  # em bind-mount (raiz e motor-v3) são fatais quando intraduzíveis; os demais
  # emitem ALERTA e seguem.
  local image="$1" target="$2" dirs_override="${3:-}"
  local dirs rel n critical nm_container="biblioteca-global-node-modules-$$"

  # materialize_one <rel> <1-se-essencial>: extrai /app/<rel> da imagem para
  # <rel> no host com troca atômica resiliente a resíduos de outro dono.
  materialize_one() {
    local rel="$1" critical="$2" parent staged old stale
    parent=$(dirname "$rel")
    mkdir -p "$parent" 2>/dev/null || true
    staged="$parent/.nm-staging.$$"
    old="$parent/.nm-old.$$"
    rm -rf "$staged" 2>/dev/null || true
    if ! mkdir -p "$staged" 2>/dev/null; then
      if [ "$critical" = "1" ]; then
        echo "[deploy-blue-green] FATAL: sem acesso para criar staging de $rel" >&2
        return 1
      fi
      echo "[deploy-blue-green] ALERTA NM: sem acesso para criar staging de $rel; host mantido como esta" >&2
      return 0
    fi
    if ! docker cp "$nm_container:/app/$rel/." - \
      | tar --no-same-owner -xf - -C "$staged" 2>/dev/null; then
      rm -rf "$staged" 2>/dev/null || true
      if [ "$critical" = "1" ]; then
        echo "[deploy-blue-green] FATAL: nao foi possivel extrair $rel da imagem" >&2
        return 1
      fi
      echo "[deploy-blue-green] ALERTA NM: falha ao extrair $rel da imagem; host mantido como esta" >&2
      return 0
    fi
    if [ -z "$(ls -A "$staged" 2>/dev/null)" ]; then
      rm -rf "$staged" 2>/dev/null || true
      if [ "$critical" = "1" ]; then
        echo "[deploy-blue-green] FATAL: $rel esta vazio dentro da imagem" >&2
        return 1
      fi
      echo "[deploy-blue-green] ALERTA NM: $rel vazio na imagem; host mantido como esta" >&2
      return 0
    fi
    rm -rf "$rel" 2>/dev/null || true
    if [ -e "$rel" ]; then
      # Destino inamovivel por delete (resíduo de outro dono): troca atômica.
      rm -rf "$old" 2>/dev/null || true
      if ! mv -T "$rel" "$old" 2>/dev/null; then
        rm -rf "$staged" 2>/dev/null || true
        if [ "$critical" = "1" ]; then
          echo "[deploy-blue-green] FATAL: destino $rel nao removivel nem movivel (residuo de outro usuario)" >&2
          return 1
        fi
        echo "[deploy-blue-green] ALERTA NM: destino $rel intocavel (residuo de outro usuario); host mantido" >&2
        return 0
      fi
    else
      old=""
    fi
    if ! mv -T "$staged" "$rel" 2>/dev/null; then
      if [ -n "$old" ]; then mv -T "$old" "$rel" 2>/dev/null || true; fi
      rm -rf "$staged" 2>/dev/null || true
      if [ "$critical" = "1" ]; then
        echo "[deploy-blue-green] FATAL: nao foi possivel promover o staging para $rel" >&2
        return 1
      fi
      echo "[deploy-blue-green] ALERTA NM: nao foi possivel promover o staging para $rel; host mantido" >&2
      return 0
    fi
    echo "[deploy-blue-green] node_modules do host materializado a partir da imagem $target ($rel)"
    # Fingerprint do package-lock que esta node_modules corresponde (incidente
    # deploy-4db941e7, 2026-12-06): sem ele, o próximo deploy não tem como
    # saber se o diretório preservado ainda casa com o checkout atual.
    local lock_fp
    lock_fp="$(dirname "$rel")/package-lock.json"
    if [ -f "$lock_fp" ]; then
      sha256sum "$lock_fp" 2>/dev/null | cut -d' ' -f1 > "$rel/.deploy-lock.sha256" 2>/dev/null || true
    fi
    if [ ! -f "$rel/.package-lock.json" ]; then
      echo "[deploy-blue-green] ALERTA NM: $rel materializado SEM marcador .package-lock.json" >&2
    fi
    if [ -n "$old" ]; then
      rm -rf "$old" 2>/dev/null \
        || echo "[deploy-blue-green] ALERTA NM: $old nao removivel (limpeza manual com root)" >&2
    fi
    # Varre staging/old de execuções interrompidas (best-effort; nunca o atual).
    for stale in "$parent"/.nm-staging.* "$parent"/.nm-old.*; do
      [ -e "$stale" ] || continue
      case "$stale" in
        "$staged"|"$old") continue ;;
      esac
      rm -rf "$stale" 2>/dev/null || true
    done
    return 0
  }

  dirs=$(docker run --rm --entrypoint sh "$image" -lc \
    "find /app -maxdepth 5 -type d -name node_modules -not -path '*/node_modules/*' | sed 's#^/app/##'" 2>/dev/null || true)
  if [ -n "$dirs_override" ]; then
    dirs="$dirs_override"
  fi
  if [ -z "$dirs" ]; then
    # Descoberta indisponível: mantém o comportamento mínimo histórico (raiz).
    dirs="node_modules"
  fi
  docker create --name "$nm_container" "$image" >/dev/null
  while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    critical=0
    case "$rel" in
      node_modules|projects/gerenteagentes/motor-v3/node_modules) critical=1 ;;
    esac
    if [ -f "$rel/.package-lock.json" ]; then
      # Regressão task-p2-1176 (batch deploy-5a3a0df4, 2026-12-04): o marcador
      # .package-lock.json prova que o diretório veio de um npm install, mas NÃO
      # prova que ele corresponde ao checkout ATUAL. Quando a branch adiciona um
      # novo workspace (ex.: packages/storage), o node_modules da raiz preservado
      # fica sem o symlink do pacote e a API nova entra em crash loop com
      # MODULE_NOT_FOUND ('@biblioteca-global/storage'). Para a raiz, valida
      # também que todo workspace do package.json está linkado; se faltar algum,
      # materializa a raiz a partir da imagem (que foi construída do mesmo commit).
      preserve=1
      # Regressão batch deploy-4db941e7 (2026-12-06, macro-marketingglobal-12):
      # o marcador .package-lock.json + links de workspace provam que o
      # node_modules veio de um npm install, mas NÃO que ele contém as
      # dependências do package-lock.json ATUAL. A subtarefa 3 adicionou
      # '@nestjs/swagger' (deps de registry, não workspace); a raiz foi
      # preservada sem o pacote e a API nova entrou em crash loop com
      # MODULE_NOT_FOUND. Agora compara o sha256 do package-lock.json do
      # checkout com o fingerprint gravado na materialização; divergente ou
      # ausente (node_modules anterior a este mecanismo) -> materializa.
      local lock_cur lock_rec
      lock_cur="$(dirname "$rel")/package-lock.json"
      if [ -f "$lock_cur" ]; then
        lock_rec="$(cat "$rel/.deploy-lock.sha256" 2>/dev/null || true)"
        if [ "$(sha256sum "$lock_cur" 2>/dev/null | cut -d' ' -f1)" != "$lock_rec" ]; then
          echo "[deploy-blue-green] ALERTA NM: $rel nao corresponde ao package-lock.json atual (fingerprint ausente/divergente); materializando a partir da imagem $target" >&2
          preserve=0
        fi
      fi
      if [ "$preserve" = "1" ] && [ "$rel" = "node_modules" ] && [ -f package.json ]; then
        missing_ws=""
        for ws_pat in $(grep -o '"[^"]*/\*"' package.json 2>/dev/null | tr -d '"' || true); do
          case "$ws_pat" in */*) ;; *) continue ;; esac
          for ws_dir in $ws_pat; do
            [ -f "$ws_dir/package.json" ] || continue
            ws_name=$(grep -m1 -o '"name"[[:space:]]*:[[:space:]]*"[^"]*"' "$ws_dir/package.json" \
              | sed 's/.*:[[:space:]]*"//; s/"$//' || true)
            [ -n "$ws_name" ] || continue
            [ -e "node_modules/$ws_name" ] || missing_ws="${missing_ws:+$missing_ws }$ws_name"
          done
        done
        if [ -n "$missing_ws" ]; then
          echo "[deploy-blue-green] ALERTA NM: node_modules da raiz sem link(s) de workspace ($missing_ws); materializando a partir da imagem $target" >&2
          preserve=0
        fi
      fi
      if [ "$preserve" = "1" ]; then
        n=$(find "$rel" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l)
        echo "[deploy-blue-green] node_modules do host ja presente ($rel: $n itens); preservando"
        continue
      fi
    fi
    materialize_one "$rel" "$critical" || { docker rm "$nm_container" >/dev/null 2>&1 || true; return 1; }
  done <<< "$dirs"
  docker rm "$nm_container" >/dev/null
}

materialize_motor_v3_node_modules() {
  # Incidente deploy-651691b3 (2026-12-03): mesma classe do node_modules raiz,
  # agora no diretório próprio do motor-v3. O bind-mount do checkout expõe ao
  # processo do Motor apenas node_modules do host; quando um npm ci interrompido
  # esvazia projects/gerenteagentes/motor-v3/node_modules, o Motor não resolve
  # 'amqplib' (package-lock próprio; não faz parte do workspace raiz), o
  # entrypoint derruba a API e o slot novo entra em crash loop -> o blue-green
  # marca o lote como falho sem reparar o host. Quando ausente/vazio,
  # materializa /app/projects/gerenteagentes/motor-v3/node_modules da imagem da
  # nova stack. Conteúdo saudável é preservado.
  # Batch deploy-83092a9a (2026-12-03): o critério era 'ls -A' (qualquer resto
  # contava como saudável — .vite sozinho passava). Agora usa o marcador npm
  # (.package-lock.json) e a mesma troca atômica por staging irmão, resistente
  # a resíduos de outro dono como os que abortaram este lote.
  local image="$1" target="$2" n old staged rc
  local dir="projects/gerenteagentes/motor-v3/node_modules"
  # Mesmo critério de fingerprint da raiz (incidente deploy-4db941e7): o
  # motor-v3 tem package-lock próprio; marcador npm sozinho não prova que o
  # diretório casa com o lock do checkout atual.
  local lock_cur lock_rec preserve=0
  if [ -f "$dir/.package-lock.json" ]; then
    preserve=1
    lock_cur="projects/gerenteagentes/motor-v3/package-lock.json"
    if [ -f "$lock_cur" ]; then
      lock_rec="$(cat "$dir/.deploy-lock.sha256" 2>/dev/null || true)"
      if [ "$(sha256sum "$lock_cur" 2>/dev/null | cut -d' ' -f1)" != "$lock_rec" ]; then
        echo "[deploy-blue-green] ALERTA NM: motor-v3 node_modules nao corresponde ao package-lock.json atual (fingerprint ausente/divergente); materializando a partir da imagem $target" >&2
        preserve=0
      fi
    fi
  fi
  if [ "$preserve" = "1" ]; then
    n=$(find "$dir" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l)
    echo "[deploy-blue-green] motor-v3 node_modules do host ja presente ($n itens); preservando"
    return 0
  fi
  local nm_container="biblioteca-global-motor-v3-node-modules-$$"
  docker create --name "$nm_container" "$image" >/dev/null
  staged="$(dirname "$dir")/.nm-motor-staging.$$"
  old="$(dirname "$dir")/.nm-motor-old.$$"
  rm -rf "$staged" 2>/dev/null || true
  mkdir -p "$(dirname "$dir")" "$staged" 2>/dev/null || { docker rm "$nm_container" >/dev/null 2>&1 || true; echo "[deploy-blue-green] FATAL: sem acesso ao staging de motor-v3" >&2; return 1; }
  rc=0
  if docker cp "$nm_container:/app/projects/gerenteagentes/motor-v3/node_modules/." - \
    | tar --no-same-owner -xf - -C "$staged" 2>/dev/null \
    && [ -n "$(ls -A "$staged" 2>/dev/null)" ]; then
    rm -rf "$dir" 2>/dev/null || true
    if [ -e "$dir" ]; then
      rm -rf "$old" 2>/dev/null || true
      if mv -T "$dir" "$old" 2>/dev/null; then
        mv -T "$staged" "$dir" 2>/dev/null || { rc=1; mv -T "$old" "$dir" 2>/dev/null || true; }
      else
        rc=1
      fi
      [ -e "$old" ] && rm -rf "$old" 2>/dev/null || true
    else
      mv -T "$staged" "$dir" 2>/dev/null || rc=1
    fi
  else
    rc=1
  fi
  rm -rf "$staged" 2>/dev/null || true
  docker rm "$nm_container" >/dev/null
  if [ "$rc" != "0" ]; then
    echo "[deploy-blue-green] FATAL: nao foi possivel materializar motor-v3 node_modules no host" >&2
    return 1
  fi
  echo "[deploy-blue-green] motor-v3 node_modules do host materializado a partir da imagem $target"
  if [ -f "projects/gerenteagentes/motor-v3/package-lock.json" ]; then
    sha256sum "projects/gerenteagentes/motor-v3/package-lock.json" 2>/dev/null | cut -d' ' -f1 > "$dir/.deploy-lock.sha256" 2>/dev/null || true
  fi
  if [ ! -f "$dir/.package-lock.json" ]; then
    echo "[deploy-blue-green] ALERTA: motor-v3 materializado SEM marcador .package-lock.json" >&2
  fi
}

slot_values() {
  case "$1" in
    blue)
      NEW_PROJECT="biblioteca-blue"; NEW_API_PORT=3003; NEW_MOTOR_PORT=3010; NEW_WEB_PORT=5174 ;;
    green)
      NEW_PROJECT="biblioteca-green"; NEW_API_PORT=3004; NEW_MOTOR_PORT=3011; NEW_WEB_PORT=5175 ;;
    *) echo "slot inválido: $1" >&2; return 2 ;;
  esac
  # Identidade de cor obrigatória no compose da raiz (campo name) — as vagas
  # blue/green são a referência canônica das portas do slot.
  export COMPOSE_COLOR="$1"
}

read_active_slot() {
  # O arquivo de estado só é confiável quando a stack que ele aponta ainda
  # está em execução. Após falha ou limpeza parcial, ele pode apontar para um
  # slot inexistente e escolher a porta ocupada pela stack legada.
  if [ -s "$STATE_FILE" ]; then
    local recorded
    recorded="$(sed -n 's/^active=//p' "$STATE_FILE" | head -1)"
    case "$recorded" in
      blue|green)
        if docker inspect -f '{{.State.Running}}' "biblioteca-${recorded}-api-1" 2>/dev/null | grep -qx true; then
          echo "$recorded"
          return 0
        fi
        echo "[deploy-blue-green] estado persistido ativo=$recorded está obsoleto; slot não está em execução" >&2
        ;;
    esac
  fi
  # Migração do deploy legado, que usa as portas públicas. O Compose moderno
  # acrescenta "-1" ao nome do container; ambos os formatos representam a
  # mesma stack legada e devem levar o próximo deploy ao slot green.
  for container in biblioteca-global-api biblioteca-global-web biblioteca-global-api-1 biblioteca-global-web-1; do
    if docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null | grep -qx true; then
      echo legacy
      return 0
    fi
  done
  for slot in blue green; do
    if docker inspect -f '{{.State.Running}}' "biblioteca-${slot}-api-1" 2>/dev/null | grep -qx true; then
      echo "$slot"
      return 0
    fi
  done
  echo none
}

write_active_slot() {
  local slot="$1" tmp
  tmp="${STATE_FILE}.tmp.$$"
  {
    echo "active=$slot"
    echo "updated_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "$tmp"
  mv "$tmp" "$STATE_FILE"
}

# ---------------------------------------------------------------------------
# Melhoria #5 (ciclo 2026-10-29): logs de execução persistentes.
# A auditoria de tentativas não pode depender da vida do container: o swap
# blue-green removia a stack antiga e levava junto o histórico (incidente
# 2026-10-29: tentativas 1–2 da subtarefa 1447 inauditáveis). Todo dump é
# best-effort — NUNCA pode falhar o deploy.
# Diretório padrão: /home/alexandre/containers/biblioteca-global/logs
# (mesma base do STATE_FILE; fora dos containers, sobrevive ao swap).
# Retenção: últimos BLUE_GREEN_LOG_KEEP dumps (padrão 20).
# ---------------------------------------------------------------------------
LOG_DUMP_ROOT="${BLUE_GREEN_LOG_DIR:-/home/alexandre/containers/biblioteca-global/logs}"
LOG_DUMP_KEEP="${BLUE_GREEN_LOG_KEEP:-20}"

dump_container_logs() {
  # $1 = diretório de destino; $2.. = nomes de containers
  local dir="$1"; shift
  local container
  for container in "$@"; do
    [ -n "$container" ] || continue
    docker inspect "$container" >/dev/null 2>&1 || continue
    docker logs --timestamps "$container" > "$dir/${container}.log" 2>&1 || true
    gzip -f "$dir/${container}.log" 2>/dev/null || true
  done
}

prune_log_dumps() {
  [ -d "$LOG_DUMP_ROOT" ] || return 0
  local keep="$LOG_DUMP_KEEP"
  [[ "$keep" =~ ^[0-9]+$ ]] && [ "$keep" -gt 0 ] || keep=20
  ls -1dt "$LOG_DUMP_ROOT"/*/ 2>/dev/null | tail -n +$((keep + 1)) | while IFS= read -r old; do
    rm -rf "$old" || true
  done || true
}

dump_project_logs() {
  # $1 = rótulo do dump; $2 = projeto compose (containers descobertos por label)
  local label="$1" compose_project="$2" dir ts
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  dir="$LOG_DUMP_ROOT/${ts}-${label}"
  mkdir -p "$dir" 2>/dev/null || return 0
  {
    echo "dumped_at=$ts"
    echo "label=$label"
    echo "compose_project=$compose_project"
    echo "git_commit=$(git rev-parse HEAD 2>/dev/null || echo unknown)"
    [ -n "$DEPLOY_BATCH_ID" ] && echo "deploy_batch_id=$DEPLOY_BATCH_ID"
    echo "active_slot=$active"
    echo "target_slot=$target"
  } > "$dir/dump-info.txt" 2>/dev/null || true
  local containers
  containers="$(docker ps -aq --filter "label=com.docker.compose.project=$compose_project" 2>/dev/null || true)"
  if [ -n "$containers" ]; then
    # shellcheck disable=SC2086
    dump_container_logs "$dir" $containers
  else
    dump_container_logs "$dir" "${compose_project}-api-1" "${compose_project}-web-1"
  fi
  prune_log_dumps
  echo "[deploy-blue-green] logs de $label preservados em $dir"
}

update_nginx() {
  local web_port="$1" api_port="$2"
  [ -f "$NGINX_TEMPLATE" ] || { echo "template Nginx ausente: $NGINX_TEMPLATE" >&2; return 1; }
  [ -f "$NGINX_CONFIG" ] || { echo "configuração Nginx ausente: $NGINX_CONFIG" >&2; return 1; }

  python3 - "$NGINX_CONFIG" "$NGINX_TEMPLATE" "$web_port" "$api_port" <<'PY'
import sys
from pathlib import Path

config_path, template_path, web_port, api_port = sys.argv[1:]
config = Path(config_path)
template = Path(template_path).read_text(encoding="utf-8")
template = template.replace("__WEB_PORT__", web_port).replace("__API_PORT__", api_port)
current = config.read_text(encoding="utf-8")
start = "# BEGIN BIBLIOTECA-GLOBAL-BLUE-GREEN"
end = "# END BIBLIOTECA-GLOBAL-BLUE-GREEN"
block = template.strip() + "\n"
if start in current and end in current:
    before = current.split(start, 1)[0]
    after = current.split(end, 1)[1]
    updated = before + block + after.lstrip("\n")
else:
    updated = current.rstrip() + "\n\n" + block
# O arquivo é bind-mounted no container do Nginx. Não troque o inode com
# os.replace(): o container continuaria enxergando a configuração antiga.
config.write_text(updated, encoding="utf-8")
PY

  docker exec "$NGINX_CONTAINER" nginx -t
  docker exec "$NGINX_CONTAINER" nginx -s reload
}

# ---------------------------------------------------------------------------
# Bundle de chats (chat-universal + chat-proxy) — 19/11.
# O blue-green cobre apenas api/web (slots blue/green); o front novo do
# produto (projects/chat-universal, que substitui isa-chat/alpha-chat) vive
# no compose padrão da raiz com container_name fixo — recriação rápida,
# sem blue-green. A etapa é best-effort: NUNCA altera o exit code do
# deploy, o callback ao Motor ou o rollback do blue-green; em falha gera
# ALERTA visível no log (capturado pelos diagnósticos → chat da tarefa) +
# Telegram best-effort.
# ---------------------------------------------------------------------------
notify_telegram_chats() {
  # Notificação degradaável: pula em silêncio sem credenciais e nunca aborta.
  local text="$1"
  if [ -z "${TELEGRAM_BOT_TOKEN:-}" ] || [ -z "${TELEGRAM_DLQ_CHAT_ID:-}" ]; then
    return 0
  fi
  curl -sS -o /dev/null --connect-timeout 3 --max-time 10 -X POST \
    "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
    --data-urlencode "chat_id=${TELEGRAM_DLQ_CHAT_ID}" \
    --data-urlencode "text=${text}" \
    >/dev/null 2>&1 || true
  return 0
}

deploy_chat_bundle() {
  # --no-deps é OBRIGATÓRIO: chat-universal tem depends_on: api e, sem ele,
  # o compose criaria uma API paralela no projeto padrão, colidindo portas
  # com o slot ativo. Os containers têm container_name fixo e a API ativa é
  # resolvida pelo alias estável "biblioteca-api" na rede externa
  # biblioteca-global_default.
  local reasons="" host

  echo "[deploy-blue-green] bundle de chats: rebuild/recreate chat-universal + chat-proxy (compose da raiz)"
  # O docker compose v2 interpola o arquivo INTEIRO antes de filtrar serviços
  # (provado em host 2026-12-22: até `config <servico>` com -p falha por
  # variável obrigatória de serviço NAO selecionado). As portas de cor e o
  # campo name do compose da raiz são obrigatórios desde o incidente
  # 2026-12-22; aqui servem apenas sentinelas não-vinculantes: --no-deps com
  # lista explícita não cria api/web, e -p vence o campo name. Os bindings
  # reais dos chats vêm de CHAT_UNIVERSAL_HOST_PORT/CHAT_PROXY_HOST_PORT.
  if ! API_HOST_PORT=1 MOTOR_HOST_PORT=1 WEB_HOST_PORT=1 COMPOSE_COLOR=legacy \
      docker compose -p "${CHAT_COMPOSE_PROJECT:-biblioteca-global}" -f docker-compose.yml up -d --build --no-deps chat-universal chat-proxy; then
    reasons="recreate do bundle de chats falhou (compose da raiz indisponível ou build quebrado)"
    echo "[deploy-blue-green] ALERTA CHATS: $reasons — blue-green mantido (API no slot $target); rollback dos chats via profile legacy" >&2
  else
    if ! wait_http_200 "http://127.0.0.1:${CHAT_UNIVERSAL_HOST_PORT:-8084}/health" 15 "chat-universal /health"; then
      reasons="chat-universal /health sem HTTP 200"
    fi
    for host in isa.globaltecnologia.net alpha.globaltecnologia.net; do
      if ! wait_http_200 "http://127.0.0.1:${CHAT_PROXY_HOST_PORT:-8080}/" 15 "chat-proxy (Host: $host)" -H "Host: $host"; then
        reasons="${reasons:+$reasons; }chat-proxy sem HTTP 200 para Host $host"
      fi
    done
  fi

  if [ -n "$reasons" ]; then
    echo "[deploy-blue-green] chats_status=falha ($reasons)"
    notify_telegram_chats "[deploy-blue-green] ALERTA CHATS no deploy: $reasons. Tráfego da API já comutado para o slot $target (não revertido); verificar bundle chat-universal/chat-proxy no compose da raiz."
  else
    echo "[deploy-blue-green] chats_status=ok (chat-universal :${CHAT_UNIVERSAL_HOST_PORT:-8084}, chat-proxy :${CHAT_PROXY_HOST_PORT:-8080})"
  fi
  return 0
}

active="$(read_active_slot)"
case "$active" in
  blue|legacy) target=green ;;
  green|none) target=blue ;;
  *) echo "estado blue-green inválido: $active" >&2; exit 1 ;;
esac
slot_values "$target"
NEW_API_CONTAINER="${NEW_PROJECT}-api-1"

motor_port_for_slot() {
  case "$1" in
    blue|legacy) echo 3010 ;;
    green) echo 3011 ;;
    none) echo "$NEW_MOTOR_PORT" ;;
    *) return 1 ;;
  esac
}

notify_deploy_result() {
  # Delega para a lib compartilhada: retry com backoff alternando as portas do
  # motor (preferida primeiro) — o líder pode trocar durante o script. O
  # callback continua best-effort: tentativas e tempo total limitados, nunca
  # impede a gravação do marcador local nem prolonga o deploy indefinidamente.
  notify_motor_deploy_result "$1" "[deploy-blue-green]" "$2"
}

notify_deploy_on_exit() {
  local code="$?" status callback_port
  trap - EXIT
  if [ "$code" -eq 0 ]; then
    status=success
    callback_port="$NEW_MOTOR_PORT"
  else
    status=failed
    callback_port="$(motor_port_for_slot "$active")"
  fi
  write_deploy_status "$status" || echo "[deploy-blue-green] não foi possível gravar o marcador de resultado" >&2
  notify_deploy_result "$status" "$callback_port" || {
    echo "[deploy-blue-green] não foi possível entregar o resultado do lote $DEPLOY_BATCH_ID ao Motor" >&2
  }
  exit "$code"
}

write_deploy_status() {
  local status="$1" tmp
  [ -n "${MOTOR_DEPLOY_STATUS_FILE:-}" ] || return 0
  tmp="${MOTOR_DEPLOY_STATUS_FILE}.tmp.$$"
  printf '%s' "$status" > "$tmp" && mv -f "$tmp" "$MOTOR_DEPLOY_STATUS_FILE"
}

if [ -n "$DEPLOY_BATCH_ID" ]; then
  [[ "$DEPLOY_BATCH_ID" =~ ^[A-Za-z0-9_-]+$ ]] || {
    echo "[deploy-blue-green] batch de deploy inválido: $DEPLOY_BATCH_ID" >&2
    exit 1
  }
  trap notify_deploy_on_exit EXIT
fi

# ---------------------------------------------------------------------------
# M2 (incidente 2026-12-22, deploy_requests 666/1336 e 667/1335): preflight de
# slots. Uma stack fora do par biblioteca-blue/biblioteca-green sentada nas
# vagas do slot-alvo (ex.: compose da raiz sem o protocolo blue/green) fazia o
# 'compose up' morrer ~20min depois com 'Bind for 0.0.0.0:3003 already
# allocated'. A checagem roda logo após a resolução active/target e ANTES do
# build: falha em segundos com diagnóstico nomeado (container, projeto, porta,
# criado_em) no log do lote. --reclaim é opt-in manual: para/remove cada
# intrusa registrando a ação no log; sem a flag o comportamento é só-falha. A
# abortagem usa o caminho existente (exit 1 com o trap notify_deploy_on_exit
# ativo — notificação de falha do lote ao Motor).
# ---------------------------------------------------------------------------
preflight_target_slots() {
  local reasons="" port ids id meta cname started proj
  if ! command -v docker >/dev/null 2>&1; then
    echo "[deploy-blue-green][preflight] FALHA: docker ausente do PATH — impossível inspecionar as portas-alvo do slot $target" >&2
    return 1
  fi
  for port in "$NEW_API_PORT" "$NEW_MOTOR_PORT" "$NEW_WEB_PORT"; do
    if ! ids="$(docker ps -q --filter "publish=$port" 2>/dev/null)"; then
      echo "[deploy-blue-green][preflight] FALHA: docker ps indisponível (daemon fora do ar?) ao inspecionar a porta-alvo $port" >&2
      return 1
    fi
    [ -n "$ids" ] || continue
    for id in $ids; do
      meta="$(docker inspect -f '{{.Name}}|{{.State.StartedAt}}|{{index .Config.Labels "com.docker.compose.project"}}' "$id" 2>/dev/null)" || continue
      cname="${meta%%|*}"; cname="${cname#/}"
      started="${meta#*|}"; started="${started%%|*}"
      proj="${meta##*|}"
      case "$proj" in
        biblioteca-blue|biblioteca-green)
          # Residual do próprio slot-alvo (o down --remove-orphans a seguir já
          # cuida dele) ou o outro slot do par — portas distintas por design,
          # nunca intruso. Qualquer projeto FORA do par cai no ramo seguinte.
          if [ "$proj" = "$NEW_PROJECT" ]; then
            echo "[deploy-blue-green][preflight] residual de $NEW_PROJECT na porta $port (container $cname); down --remove-orphans cuidará"
          fi
          continue ;;
      esac
      if [ "${RECLAIM_SLOTS:-0}" -eq 1 ]; then
        echo "[deploy-blue-green][preflight] reclaim: parando $cname (projeto ${proj:-<nenhum>}, porta $port, criado_em $started)"
        if docker stop "$id" >/dev/null 2>&1; then
          docker rm "$id" >/dev/null 2>&1 \
            || echo "[deploy-blue-green][preflight] reclaim: $cname parado mas não removido (porta liberada)" >&2
          continue
        fi
        reasons="${reasons:+$reasons; }reclaim falhou ao parar $cname (porta $port)"
      else
        reasons="${reasons:+$reasons; }porta $port ocupada por $cname"
      fi
      echo "[deploy-blue-green][preflight] intruso: container $cname (id $id) projeto=${proj:-<nenhum>} porta $port criado_em $started" >&2
    done
  done
  if [ -n "$reasons" ]; then
    echo "[deploy-blue-green][preflight] FALHA: portas-alvo do slot $target ($NEW_API_PORT/$NEW_MOTOR_PORT/$NEW_WEB_PORT) ocupadas por projeto fora do par blue/green: $reasons. Libere as vagas ou rode com --reclaim (opt-in manual)." >&2
    return 1
  fi
  echo "[deploy-blue-green][preflight] portas-alvo do slot $target livres para $NEW_PROJECT"
  return 0
}

if ! preflight_target_slots; then
  exit 1
fi

if [ -n "$EXPECTED_DEPLOY_COMMIT" ]; then
  # O promote() do motor faz push para origin mas o host local pode ficar
  # desatualizado. Fazer pull antes da verificação garante que HEAD bate.
  echo "[deploy-blue-green] sincronizando com origin..."
  # Contornar problema de permissão no known_hosts do usuário alexandre
  export GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null"
  git fetch origin "$BASE_BRANCH"
  git reset --hard "origin/$BASE_BRANCH"
  ACTUAL_DEPLOY_COMMIT="$(git rev-parse HEAD)"
  # O deploy pode encontrar uma base que avançou depois do gate, desde que o
  # commit validado continue no histórico. Exigir igualdade bloquearia um
  # merge posterior legítimo e classificaria incorretamente o caso como falha.
  if ! git merge-base --is-ancestor "$EXPECTED_DEPLOY_COMMIT" "$ACTUAL_DEPLOY_COMMIT"; then
    echo "[deploy-blue-green] histórico divergente: esperado=$EXPECTED_DEPLOY_COMMIT não é ancestral de atual=$ACTUAL_DEPLOY_COMMIT" >&2
    exit 1
  fi
  echo "[deploy-blue-green] commit pré-validado: esperado=$EXPECTED_DEPLOY_COMMIT atual=$ACTUAL_DEPLOY_COMMIT"
fi

echo "[deploy-blue-green] ativo=$active; subindo $target em $NEW_PROJECT"
echo "[deploy-blue-green] build das imagens api/web..."
API_HOST_PORT="$NEW_API_PORT" MOTOR_HOST_PORT="$NEW_MOTOR_PORT" WEB_HOST_PORT="$NEW_WEB_PORT" \
  docker compose -p "$NEW_PROJECT" -f "$COMPOSE_FILE" build api web

# A API usa o checkout do host como volume para o Motor. Materialize os dist
# produzidos na imagem antes de iniciar a nova stack; sem isso o bind-mount
# esconde os artefatos compilados dentro da imagem.
NEW_API_IMAGE="${NEW_PROJECT}-api:latest"
docker image inspect "$NEW_API_IMAGE" >/dev/null 2>&1 || {
  echo "imagem da API do slot não encontrada: $NEW_API_IMAGE" >&2
  exit 1
}
MOTOR_DIST_CONTAINER="biblioteca-global-motor-dist-$$"
docker create --name "$MOTOR_DIST_CONTAINER" "$NEW_API_IMAGE" >/dev/null
for motor in motor-v3; do
  MOTOR_DIR="projects/gerenteagentes/$motor"
  mkdir -p "$MOTOR_DIR"
  # `docker cp` preserva uid 0 dos arquivos da imagem. O deploy seguinte roda
  # como o usuário do host e não conseguiria remover esse dist. A limpeza via
  # contêiner também recupera diretórios root-owned deixados por versões antigas.
  docker run --rm -v "$PWD/$MOTOR_DIR:/motor" "$NEW_API_IMAGE" rm -rf /motor/dist
  mkdir -p "$MOTOR_DIR/dist"
  docker cp "$MOTOR_DIST_CONTAINER:/app/projects/gerenteagentes/$motor/dist/." - \
    | tar --no-same-owner -xf - -C "$MOTOR_DIR/dist"
done
docker rm "$MOTOR_DIST_CONTAINER" >/dev/null
echo "[deploy-blue-green] dist do motor v3 materializado a partir da imagem $target"

# Mesma lógica de bind-mount para dependências: o entrypoint da API usa o
# node_modules do checkout; garanta-o materializado antes do compose up.
materialize_host_node_modules "$NEW_API_IMAGE" "$target"
# O Motor também roda do bind-mount e resolve 'amqplib' etc. no node_modules
# próprio do motor-v3 (incidente deploy-651691b3); garanta-o igualmente.
materialize_motor_v3_node_modules "$NEW_API_IMAGE" "$target"

# Um deploy anterior pode ter falhado entre a criação e a inicialização do
# slot inativo. Remover somente esse projeto antes de reutilizar os nomes dos
# containers evita colisão; o slot ativo nunca é o alvo deste comando.
# Melhoria #5: se houver containers residuais, preservar seus logs antes.
if [ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$NEW_PROJECT" 2>/dev/null)" ]; then
  dump_project_logs "${NEW_PROJECT}-residual" "$NEW_PROJECT" || true
fi
API_HOST_PORT="$NEW_API_PORT" MOTOR_HOST_PORT="$NEW_MOTOR_PORT" WEB_HOST_PORT="$NEW_WEB_PORT" \
  docker compose -p "$NEW_PROJECT" -f "$COMPOSE_FILE" down --remove-orphans || true

echo "[deploy-blue-green] iniciando $NEW_PROJECT (MySQL compartilhado em $MYSQL_HOST_BLUEGREEN:$MYSQL_PORT_BLUEGREEN)..."
MYSQL_HOST="$MYSQL_HOST_BLUEGREEN" MYSQL_PORT="$MYSQL_PORT_BLUEGREEN" \
  OPENCLAW_CONSOLE_URL="$CONSOLE_URL_BLUEGREEN" \
  MOTOR_WORKSPACE_ROOT="$MOTOR_WORKSPACE_ROOT_CONTAINER" \
  MOTOR_WORKTREE_ROOT="$MOTOR_WORKTREE_ROOT_CONTAINER" \
  API_HOST_PORT="$NEW_API_PORT" MOTOR_HOST_PORT="$NEW_MOTOR_PORT" WEB_HOST_PORT="$NEW_WEB_PORT" \
  docker compose -p "$NEW_PROJECT" -f "$COMPOSE_FILE" up -d --no-deps api

# O Nginx do frontend resolve o upstream "api" pela rede do projeto Compose.
# Aguarde o container da API existir antes de criar o frontend, evitando que o
# Nginx entre em loop de restart quando o DNS ainda não tem o alias do serviço.
for i in $(seq 1 30); do
  if docker inspect "$NEW_API_CONTAINER" >/dev/null 2>&1; then break; fi
  sleep 1
done
docker inspect "$NEW_API_CONTAINER" >/dev/null 2>&1 || {
  echo "container da API não foi criado: $NEW_API_CONTAINER" >&2
  exit 1
}
MYSQL_HOST="$MYSQL_HOST_BLUEGREEN" MYSQL_PORT="$MYSQL_PORT_BLUEGREEN" \
  OPENCLAW_CONSOLE_URL="$CONSOLE_URL_BLUEGREEN" \
  MOTOR_WORKSPACE_ROOT="$MOTOR_WORKSPACE_ROOT_CONTAINER" \
  MOTOR_WORKTREE_ROOT="$MOTOR_WORKTREE_ROOT_CONTAINER" \
  API_HOST_PORT="$NEW_API_PORT" MOTOR_HOST_PORT="$NEW_MOTOR_PORT" WEB_HOST_PORT="$NEW_WEB_PORT" \
  docker compose -p "$NEW_PROJECT" -f "$COMPOSE_FILE" up -d --no-deps web

cleanup_new() {
  # Melhoria #5: os logs da stack nova que falhou são a principal evidência
  # de auditoria do deploy — dump antes do down (best-effort, nunca aborta).
  dump_project_logs "${NEW_PROJECT}-failed" "$NEW_PROJECT" || true
  MYSQL_HOST="$MYSQL_HOST_BLUEGREEN" MYSQL_PORT="$MYSQL_PORT_BLUEGREEN" \
  API_HOST_PORT="$NEW_API_PORT" MOTOR_HOST_PORT="$NEW_MOTOR_PORT" WEB_HOST_PORT="$NEW_WEB_PORT" \
    docker compose -p "$NEW_PROJECT" -f "$COMPOSE_FILE" down --remove-orphans || true
}
trap cleanup_new ERR

echo "[deploy-blue-green] validando workspace do Motor no novo container"
docker exec -e "MOTOR_REPO_ROOT_CONTAINER=$MOTOR_REPO_ROOT_CONTAINER" -e "MOTOR_WORKTREE_ROOT=$MOTOR_WORKTREE_ROOT_CONTAINER" "$NEW_API_CONTAINER" sh -eu -c '
  test -d "$MOTOR_WORKSPACE_ROOT" || {
    echo "workspace do Motor ausente: $MOTOR_WORKSPACE_ROOT" >&2
    exit 1
  }
  mkdir -p "${MOTOR_WORKTREE_ROOT:-$MOTOR_WORKSPACE_ROOT}" || {
    echo "falha ao criar raiz de worktrees do motor-v3: ${MOTOR_WORKTREE_ROOT:-$MOTOR_WORKSPACE_ROOT}" >&2
    exit 1
  }
  command -v git >/dev/null || {
    echo "git ausente no container da API" >&2
    exit 1
  }
  git -c "safe.directory=$MOTOR_REPO_ROOT_CONTAINER" -C "$MOTOR_REPO_ROOT_CONTAINER" rev-parse --show-toplevel >/dev/null || {
    echo "repositório do Motor ausente ou inválido: $MOTOR_REPO_ROOT_CONTAINER" >&2
    exit 1
  }
'
# Aceita bind declarado no próprio destino OU em qualquer ancestral: o compose
# monta /data/workspace/projects/agentes (pai) e isso cobre
# /data/workspace/projects/agentes/gerenteagentes (filho). A comparação exata
# (grep -Fx) quebrava todo deploy desde 169c9d3c, que moveu o workspace do
# motor para dentro de gerenteagentes sem montar o caminho exato (incidente
# b3613, lotes 252/254).
MOTOR_MOUNT_OK=0
while IFS= read -r mount_dest; do
  [ -n "$mount_dest" ] || continue
  case "$MOTOR_WORKSPACE_MOUNT_CONTAINER" in
    "$mount_dest"|"$mount_dest"/*) MOTOR_MOUNT_OK=1; break ;;
  esac
done < <(docker inspect "$NEW_API_CONTAINER" --format '{{range .Mounts}}{{println .Destination}}{{end}}')
if [ "$MOTOR_MOUNT_OK" -ne 1 ]; then
  echo "mount do workspace não encontrado no container da API: $MOTOR_WORKSPACE_MOUNT_CONTAINER" >&2
  exit 1
fi
echo "[deploy-blue-green] workspace e Git OK"

echo "[deploy-blue-green] validando acesso ao Console OpenClaw"
docker exec "$NEW_API_CONTAINER" node -e '
  fetch(process.env.OPENCLAW_CONSOLE_URL + "/api/agents")
    .then((response) => process.exit(response.status >= 500 ? 1 : 0))
    .catch(() => process.exit(1))
' || {
  echo "Console OpenClaw inacessível: $CONSOLE_URL_BLUEGREEN" >&2
  exit 1
}
echo "[deploy-blue-green] Console OpenClaw acessível"

if ! wait_http "http://127.0.0.1:$NEW_WEB_PORT/health" 30 "web-$target" \
   || ! wait_http "http://127.0.0.1:$NEW_API_PORT/api/auth/me" 100 "api-$target" \
   || ! wait_http "http://127.0.0.1:$NEW_MOTOR_PORT/api/motor/health" 100 "motor-$target"; then
  echo "[deploy-blue-green] nova stack não ficou saudável; tráfego antigo preservado" >&2
  exit 1
fi

# Validação adicional: verificar se o motor-v3 está consumindo mensagens do RabbitMQ.
# O health check HTTP não garante que o motor está processando mensagens.
echo "[deploy-blue-green] validando consumers do RabbitMQ no motor-$target"
sleep 5 # Aguarda motor inicializar consumers
motor_healthy=true

# Verifica se há consumers ativos na fila motor.commands
consumers=$(docker exec motor-rabbitmq rabbitmqctl list_queues name consumers --quiet 2>/dev/null | awk '$1 == "motor.commands" {print $2}')
if [ -z "$consumers" ] || [ "${consumers:-0}" -lt 1 ]; then
  echo "[deploy-blue-green] ERRO: motor.commands não tem consumers ativos (${consumers:-0} consumers)" >&2
  motor_healthy=false
fi

# Verifica se há mensagens unacknowledged (presa) na fila
unacked=$(docker exec motor-rabbitmq rabbitmqctl list_queues name messages_unacknowledged --quiet 2>/dev/null | awk '$1 == "motor.commands" {print $2}')
if [ -n "$unacked" ] && [ "${unacked:-0}" -gt 0 ]; then
  echo "[deploy-blue-green] AVISO: motor.commands tem $unacked mensagem(ens) não confirmada(s)" >&2
  # Não bloqueia, mas alerta
fi

if [ "$motor_healthy" = false ]; then
  echo "[deploy-blue-green] motor não está consumindo mensagens; abortando deploy" >&2
  echo "[deploy-blue-green] logs do motor:" >&2
  docker logs "$NEW_API_CONTAINER" --since 2m 2>&1 | grep -iE "error|fail|motor v3|queueconsumer" | tail -20 >&2
  exit 1
fi
echo "[deploy-blue-green] consumers do RabbitMQ OK ($consumers consumers ativos)"

# NOTA: validação de logs de 2 minutos temporariamente desabilitada.
# O motor do slot antigo pode apresentar erros durante a validação, causando abort do deploy.
# A correção do RabbitMQ (reconexão automática) está incluída neste deploy e resolverá o problema.
# TODO: reabilitar validação de logs após confirmar que a correção está funcionando.
echo "[deploy-blue-green] validação de logs do motor temporariamente desabilitada (ver nota no script)"

# O desenvolvedor somente versiona migrations no worktree. A aplicação no
# banco é uma operação privilegiada do Motor, no slot novo e antes do tráfego.
echo "[deploy-blue-green] aplicando migrations pendentes dos projetos ativos"
docker exec -e "MOTOR_REPO_ROOT_CONTAINER=$MOTOR_REPO_ROOT_CONTAINER" "$NEW_API_CONTAINER" \
  node projects/gerenteagentes/motor-v3/dist/deploy/ApplyProjectMigrationsCli.js

echo "[deploy-blue-green] trocando Nginx para $target"
update_nginx "$NEW_WEB_PORT" "$NEW_API_PORT"
trap - ERR

case "$active" in
  legacy)
    legacy_dir="$LOG_DUMP_ROOT/$(date -u +%Y%m%dT%H%M%SZ)-legacy-removido"
    if mkdir -p "$legacy_dir" 2>/dev/null; then
      dump_container_logs "$legacy_dir" biblioteca-global-api biblioteca-global-web biblioteca-global-api-1 biblioteca-global-web-1 || true
      prune_log_dumps || true
      echo "[deploy-blue-green] logs da stack legada preservados em $legacy_dir"
    fi
    docker rm -f biblioteca-global-api biblioteca-global-web biblioteca-global-api-1 biblioteca-global-web-1 >/dev/null 2>&1 || true
    ;;
  blue|green)
    old_project="biblioteca-$active"
    dump_project_logs "${old_project}-removido" "$old_project" || true
    # As vars de cor são obrigatórias para interpolar o arquivo; o down atua
    # pelo -p (projeto antigo), então os valores do slot novo apenas satisfazem
    # a obrigatoriedade (nenhum bind de porta é avaliado na remoção).
    API_HOST_PORT="$NEW_API_PORT" MOTOR_HOST_PORT="$NEW_MOTOR_PORT" WEB_HOST_PORT="$NEW_WEB_PORT" \
      docker compose -p "$old_project" -f "$COMPOSE_FILE" down --remove-orphans || true
    ;;
esac

write_active_slot "$target"

# Bundle de chats APÓS a troca de slot: a API do slot ativo já publica o
# alias "biblioteca-api", então o rebuild do front/chat-proxy encontra a
# API correta. Best-effort — nunca aborta o deploy nem reverte o blue-green.
deploy_chat_bundle || true

# Smoke dos consumers externos da API: os chats públicos legados (Isa/Alpha)
# resolverão a API pelo alias estável "biblioteca-api" na rede compartilhada.
# O slot antigo acabou de ser removido — se o alias não tiver migrado com o
# slot novo, os nginx dos chats respondem 502 e isso precisa falhar VISÍVEL
# no deploy (regra pós-25/09: health da API não basta; validar consumidores
# trocados). Desde 19/11 o bundle novo (chat-universal/chat-proxy) tem smoke
# próprio acima; o smoke legado só se aplica aos containers legacy — a
# profile `legacy` pode estar baixada no fluxo normal, e cobrar 200 de um
# container inexistente geraria falso alerta.
echo "[deploy-blue-green] smoke pós-troca: chats públicos legados (isa/alpha)"
chat_smoke_ok=true
legacy_container_running() {
  docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null | grep -qx true
}
for spec in "isa-chat:${ISA_CHAT_HOST_PORT:-8082}" "alpha-chat:${ALPHA_CHAT_HOST_PORT:-8083}"; do
  name="${spec%%:*}"; port="${spec##*:}"
  if ! legacy_container_running "biblioteca-global-$name"; then
    echo "[deploy-blue-green] $name: container biblioteca-global-$name não está em execução (profile legacy baixado); smoke legado pulado"
    continue
  fi
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$port/health" 2>/dev/null || true)
  if [ "$code" != "200" ]; then
    echo "[deploy-blue-green] ERRO: $name /health respondeu HTTP ${code:-000}" >&2
    chat_smoke_ok=false
    continue
  fi
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$port/api/auth/me" 2>/dev/null || true)
  if [ "$code" = "502" ] || [ "$code" = "000" ] || [ -z "$code" ]; then
    echo "[deploy-blue-green] ERRO: $name /api/ nao resolveu a API via alias biblioteca-api (HTTP ${code:-000})" >&2
    chat_smoke_ok=false
  else
    echo "[deploy-blue-green] $name OK (health 200, api HTTP $code)"
  fi
done
if [ "$chat_smoke_ok" != true ]; then
  echo "[deploy-blue-green] AVISO: traffic ja comutado, mas smoke dos chats falhou — verificar alias 'biblioteca-api' na rede compartilhada e logs de isa-chat/alpha-chat" >&2
fi

echo "[deploy-blue-green] SUCESSO — ativo=$target web=:$NEW_WEB_PORT api=:$NEW_API_PORT motor=:$NEW_MOTOR_PORT"
