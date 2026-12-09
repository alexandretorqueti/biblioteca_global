#!/usr/bin/env bash
# Ambiente de testes por funcionalidade (GF17) — script do HOST.
# Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §7 e §9.
#
# Sobe/derruba, sob demanda, um compose project DEDICADO `biblioteca-test-<slug>`
# construído a partir de `feat/<slug>`: API isolada apontando para o MySQL
# compartilhado informado por parâmetro (SEM rodar migrations e SEM Motor —
# o entrypoint da imagem é substituído no compose gerado), front dedicado em
# porta própria e volumes nomeados prefixados pelo projeto.
#
# Uso:
#   ambiente-teste.sh up   <slug> <repoRoot> <portaApi> <portaFront> <mysqlHost> <mysqlPort>
#   ambiente-teste.sh down <slug>
#
# Guardas R5 (invioláveis):
#   * slug vazio/malformado é recusado ANTES de qualquer chamada docker;
#   * todo `docker compose` deste script carrega `-p biblioteca-test-<slug>` —
#     nenhum comando compose é executado contra os slots de produção (blue/green)
#     nem contra o projeto legado;
#   * nenhum container é parado/removido quando o nome não começa com
#     `biblioteca-test-` (nenhum stop/restart de container existe neste script);
#   * as portas publicadas são validadas como LIVRES via `ss -ltn` antes do up —
#     porta ocupada é falha clara, sem tentar matar o ocupante;
#   * o worktree do ambiente vive fora do checkout do repositório
#     (${AMBIENTE_TESTE_ROOT:-$HOME/ambientede}/<slug>/src) e o up recusa
#     qualquer caminho que caia dentro de <repoRoot>.
#
# Saída do UP em sucesso: linhas `URL_FRONT=`/`URL_API=` e última linha `OK ...`.
# DOWN é idempotente: projeto/worktree inexistentes = sucesso.
#
# Validação manual em staging (aceite GF17 — subir 2 ambientes, acessar portas,
# derrubar, produção intacta):
#   1. antes/depois: `docker ps` e o arquivo de estado blue-green do host devem
#      permanecer idênticos (o script nunca toca os slots);
#   2. up demo A (par de portas livres, ex. 3298/3299) e up demo B (3296/3297):
#      projects/gerenteagentes/scripts/ambiente-teste.sh up <slug> <repoRoot> \
#        3298 3299 host.docker.internal 3308
#   3. curl http://127.0.0.1:<portaFront>/health (200) e
#      curl http://127.0.0.1:<portaApi>/api/auth/me (qualquer HTTP < 500);
#   4. docker ps --filter name=biblioteca-test- (apenas os dois projetos);
#   5. ambiente-teste.sh down <slug> → containers, volumes e worktree removidos.
set -euo pipefail

LOG_PREFIX="[ambiente-teste]"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# wait_http / wait_http_200 extraídos do padrão do deploy (lib/http-wait.sh).
WAIT_LOG_PREFIX="$LOG_PREFIX"
# shellcheck source=lib/http-wait.sh
. "${SCRIPT_DIR}/lib/http-wait.sh"

log() { echo "${LOG_PREFIX} $*"; }
fail() { echo "${LOG_PREFIX} ERRO: $*" >&2; exit 1; }

usage() {
  echo "uso: ambiente-teste.sh up <slug> <repoRoot> <portaApi> <portaFront> <mysqlHost> <mysqlPort>" >&2
  echo "     ambiente-teste.sh down <slug>" >&2
  exit 2
}

# ---------------------------------------------------------------------------
# Guardas R5 — validação de argumentos (antes de qualquer docker)
# ---------------------------------------------------------------------------

# Slug = mesmo domínio do sanitizador do plano (ambiente-teste-plan.ts):
# ^[a-z0-9][a-z0-9_-]*$; limita a 46 chars para o projeto compose caber em 63.
validar_slug() {
  local slug="$1"
  [ -n "$slug" ] || fail "slug vazio"
  [[ "$slug" =~ ^[a-z0-9][a-z0-9_-]{0,46}$ ]] \
    || fail "slug malformado: '${slug}' (esperado ^[a-z0-9][a-z0-9_-]{0,46}$ — minúsculas, sem espaços/barras)"
}

validar_porta() {
  local valor="$1" rotulo="$2"
  [[ "$valor" =~ ^[0-9]+$ ]] || fail "porta inválida (${rotulo}): '${valor}'"
  (( valor >= 1024 && valor <= 65535 )) || fail "porta fora da faixa 1024-65535 (${rotulo}): ${valor}"
}

validar_host() {
  local host="$1"
  [[ "$host" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || fail "host MySQL inválido: '${host}'"
}

# Porta livre segundo `ss -ltn`. Sem `ss` no host a guarda é obrigatória e o
# comando falha (nunca assume porta livre às cegas). Retorna 0 livre / 1 ocupada.
porta_ocupada() {
  local porta="$1"
  command -v ss >/dev/null 2>&1 || fail "ss ausente no host: guarda de portas exige ss -ltn"
  ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${porta}\$"
}

# ---------------------------------------------------------------------------
# Raiz dos ambientes (NUNCA dentro do checkout de trabalho dos slots)
# ---------------------------------------------------------------------------

resolver_ambiente_root() {
  local root="${AMBIENTE_TESTE_ROOT:-${HOME:-/tmp}/ambientede}"
  mkdir -p "$root" || fail "sem permissão para criar AMBIENTE_TESTE_ROOT: ${root}"
  ( cd "$root" && pwd -P )
}

# ---------------------------------------------------------------------------
# Compose dedicado (template embutido — mesmo espírito do script de deploy)
#
# Decisões do template:
# - `name: biblioteca-test-<slug>` + prefixo explícito nos volumes nomeados;
# - API com entrypoint substituído: o entrypoint padrão da imagem roda
#   migrations e o Motor; aqui NÃO existe flag para desativá-los, então o
#   compose simplesmente NÃO invoca o entrypoint (Nem ApplyProjectMigrationsCli
#   via docker exec em lugar algum) — só a API sobe;
# - MySQL compartilhado vem por parâmetro (MYSQL_HOST/MYSQL_PORT literais);
#   demais segredos vêm do ambiente (.env do repoRoot) via interpolação do
#   compose — nada de segredo gravado em disco no compose gerado;
# - nenhuma rede externa/alias compartilhado: o ambiente não pode sequestrar
#   tráfego de produção;
# - nenhuma publicação da porta do Motor.
# ---------------------------------------------------------------------------

gerar_compose() {
  local dest="$1"
  cat > "$dest" <<EOF
# Gerado por scripts/ambiente-teste.sh (GF17) — NÃO editar à mão.
# Ambiente de testes efêmero da funcionalidade '${SLUG}': projeto dedicado,
# portas próprias, volumes prefixados, MySQL compartilhado SEM migrations e
# SEM Motor (entrypoint da imagem substituído no serviço api).
name: biblioteca-test-${SLUG}
services:
  api:
    build:
      context: ${WORKTREE_DIR}
      dockerfile: apps/api/Dockerfile
      network: host
    restart: unless-stopped
    # GF17: sem migrations e sem Motor no ambiente de testes — o entrypoint
    # padrão da imagem aplica migrations/shared e inicia o Motor; iniciamos
    # apenas a API a partir do código da imagem construída do worktree.
    entrypoint: ["sh", "-c", "cd /app/apps/api && exec node -r @swc-node/register src/main.ts"]
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      MYSQL_HOST: ${MYSQL_HOST_VALIDO}
      MYSQL_PORT: "${MYSQL_PORT_VALIDO}"
      MYSQL_DATABASE: \${MYSQL_DATABASE:-core}
      MYSQL_USER: \${MYSQL_USER:-biblioteca}
      MYSQL_PASSWORD: \${MYSQL_PASSWORD:-}
      MYSQL_ROOT_PASSWORD: \${MYSQL_ROOT_PASSWORD:-}
      JWT_SECRET: \${JWT_SECRET:-}
      AUTH_CODE_SECRET: \${AUTH_CODE_SECRET:-}
      PROVISION_TOKEN: \${PROVISION_TOKEN:-}
      FORJADOR_TOKEN: \${FORJADOR_TOKEN:-}
      ISA_VERIFICATION_SECRET: \${ISA_VERIFICATION_SECRET:-}
      LIBRARY_REALTIME_EVENTS_TOKEN: \${LIBRARY_REALTIME_EVENTS_TOKEN:-}
      # Variáveis REQUIRED pelo EnvService da API (billing/vitrine/tenant) que o
      # compose de produção (infra/docker/compose.biblioteca.yaml) também
      # encaminha. Sem elas o AppModule falha no boot e o healthcheck nunca
      # passa — validação GF17 em staging (04/12) expôs a whitelist incompleta.
      PSP_PROVIDER: \${PSP_PROVIDER:-mercadopago}
      PSP_ACCESS_TOKEN: \${PSP_ACCESS_TOKEN:-}
      PSP_WEBHOOK_SECRET: \${PSP_WEBHOOK_SECRET:-}
      TENANT_INGEST_TOKEN: \${TENANT_INGEST_TOKEN:-}
      VITRINE_PERSONALIDADE_AGENT_ID: \${VITRINE_PERSONALIDADE_AGENT_ID:-definicao-personalidade-agentes}
      VITRINE_PERSONALIDADE_BFF_UPSTREAM: \${VITRINE_PERSONALIDADE_BFF_UPSTREAM:-}
      VITRINE_WHATSAPP_BFF_UPSTREAM: \${VITRINE_WHATSAPP_BFF_UPSTREAM:-}
      VITRINE_INTEGRACOES_ENCRYPTION_KEY: \${VITRINE_INTEGRACOES_ENCRYPTION_KEY:-}
      VITRINE_AGENTE_WORKSPACE_ROOT: \${VITRINE_AGENTE_WORKSPACE_ROOT:-/data/workspace/projects/agentes}
      OPENCLAW_CONSOLE_URL: \${OPENCLAW_CONSOLE_URL:-http://host.docker.internal:6280}
      API_PORT: 3001
    ports:
      - "${PORTA_API}:3001"
    volumes:
      - biblioteca-test-${SLUG}_vendas-documentos:/data/vendas-documentos
      - biblioteca-test-${SLUG}_anexos:/data/gestao-tarefas-anexos
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://localhost:3001/api/auth/me').then((r) => process.exit(r.status < 500 ? 0 : 1)).catch(() => process.exit(1))"]
      interval: 10s
      timeout: 5s
      retries: 12
      start_period: 45s
  web:
    build:
      context: ${WORKTREE_DIR}
      dockerfile: apps/web/Dockerfile
      network: host
    restart: unless-stopped
    depends_on:
      api:
        condition: service_healthy
    ports:
      - "${PORTA_FRONT}:80"
    healthcheck:
      test: ["CMD-SHELL", "wget -q -O - http://127.0.0.1/health | grep -q '^ok\$'"]
      interval: 10s
      timeout: 5s
      retries: 12
      start_period: 10s
volumes:
  biblioteca-test-${SLUG}_vendas-documentos: {}
  biblioteca-test-${SLUG}_anexos: {}
EOF
}

# ---------------------------------------------------------------------------
# UP
# ---------------------------------------------------------------------------

cmd_up() {
  [ "$#" -eq 6 ] || usage
  SLUG="$1"
  local repo_root="$2"
  PORTA_API="$3"
  PORTA_FRONT="$4"
  local mysql_host_param="$5"
  local mysql_port_param="$6"

  # Guarda R5: valida tudo ANTES de qualquer docker.
  validar_slug "$SLUG"
  validar_porta "$PORTA_API" portaApi
  validar_porta "$PORTA_FRONT" portaFront
  validar_host "$mysql_host_param"
  validar_porta "$mysql_port_param" mysqlPort
  [ "$PORTA_API" != "$PORTA_FRONT" ] || fail "portaApi e portaFront não podem ser iguais: ${PORTA_API}"
  [ -d "$repo_root" ] || fail "repoRoot ausente: ${repo_root}"
  local repo_abs
  repo_abs="$(git -C "$repo_root" rev-parse --show-toplevel 2>/dev/null)" \
    || fail "repoRoot não é um repositório git: ${repo_root}"

  # Guarda R5: portas livres antes de subir (falha clara, sem matar ocupante).
  porta_ocupada "$PORTA_API" && fail "porta ocupada: ${PORTA_API} (escolha outra porta; nenhum processo será morto)"
  porta_ocupada "$PORTA_FRONT" && fail "porta ocupada: ${PORTA_FRONT} (escolha outra porta; nenhum processo será morto)"

  AMBIENTE_ROOT="$(resolver_ambiente_root)"
  AMBIENTE_DIR="${AMBIENTE_ROOT}/${SLUG}"
  WORKTREE_DIR="${AMBIENTE_DIR}/src"
  COMPOSE_PATH="${AMBIENTE_DIR}/compose.yml"
  # Guarda R5: o worktree do ambiente NUNCA pode cair dentro do checkout.
  case "$WORKTREE_DIR" in
    "$repo_abs"|"$repo_abs"/*) fail "AMBIENTE_TESTE_ROOT dentro do checkout do repositório: ${AMBIENTE_ROOT}" ;;
  esac

  # 1) Fetch melhor esforço de origin/feat/<slug> — padrão GF11
  #    (resolveOriginBaseCommit): falha de rede nunca interrompe; degrada para
  #    a ref remota rastreada e, em último caso, a ref local.
  local branch="feat/${SLUG}"
  local sha="" fetch_ok=0
  if git -C "$repo_abs" fetch --quiet origin "$branch" 2>/dev/null; then
    fetch_ok=1
  else
    log "aviso: fetch origin/${branch} falhou; degradando para refs locais (padrão GF11)"
  fi
  if [ "$fetch_ok" = "1" ]; then
    sha="$(git -C "$repo_abs" rev-parse --verify FETCH_HEAD 2>/dev/null || true)"
  fi
  [[ "$sha" =~ ^[a-f0-9]{7,64}$ ]] || sha="$(git -C "$repo_abs" rev-parse --verify "origin/${branch}" 2>/dev/null || true)"
  [[ "$sha" =~ ^[a-f0-9]{7,64}$ ]] || sha="$(git -C "$repo_abs" rev-parse --verify "$branch" 2>/dev/null || true)"
  [[ "$sha" =~ ^[a-f0-9]{7,64}$ ]] || fail "branch ${branch} ilegível em origin e local: nada a subir"

  # 2) Worktree destacado em pasta dedicada (re-up substitui o ambiente anterior).
  mkdir -p "$AMBIENTE_DIR"
  if [ -e "$WORKTREE_DIR" ]; then
    git -C "$repo_abs" worktree remove --force "$WORKTREE_DIR" >/dev/null 2>&1 || true
    rm -rf "$WORKTREE_DIR"
  fi
  git -C "$repo_abs" worktree prune >/dev/null 2>&1 || true
  git -C "$repo_abs" worktree add --detach "$WORKTREE_DIR" "$sha" >/dev/null 2>&1 \
    || fail "git worktree add falhou: ${WORKTREE_DIR} @ ${sha:0:10}"

  # 3) Dependências do worktree: quando o host tem npm, `npm ci` valida a
  #    árvore antes do build (código quebrado não sobe ambiente de teste). Em
  #    hosts sem node (ServerIA de produção: só docker/git no PATH), a
  #    instalação e a validação acontecem DENTRO das imagens — os Dockerfiles
  #    rodam `npm ci --include=dev` e o build do passo 5 é o gate equivalente
  #    (contexto .dockerignore já exclui node_modules, o npm do host nunca é
  #    consumido pelo build). Ausência de npm é avisada, nunca decisiva.
  local npm_log="${AMBIENTE_DIR}/npm-ci.log"
  if command -v npm >/dev/null 2>&1; then
    if ! ( cd "$WORKTREE_DIR" && npm ci ) >"$npm_log" 2>&1; then
      tail -n 20 "$npm_log" >&2 || true
      fail "npm ci falhou no worktree ${WORKTREE_DIR} (detalhes: ${npm_log})"
    fi
  else
    log "aviso: npm ausente no host — instalação/validação de dependências será feita dentro do build das imagens"
  fi

  # 4) Segredos do compose: .env do repoRoot no ambiente (best-effort — sem
  #    .env o compose usa defaults e a própria subida revela o problema).
  if [ -f "${repo_abs}/.env" ]; then
    set -a
    # shellcheck disable=SC1091
    . "${repo_abs}/.env" 2>/dev/null || log "aviso: falha ao ler .env do repoRoot; usando defaults"
    set +a
  fi
  # O MySQL compartilhado é SEMPRE o informado por parâmetro — nunca o do .env.
  local MYSQL_HOST_VALIDO="$mysql_host_param"
  local MYSQL_PORT_VALIDO="$mysql_port_param"

  # 5) Compose dedicado + build + up (todo docker compose com -p biblioteca-test-).
  gerar_compose "$COMPOSE_PATH"
  log "construindo imagens do ambiente biblioteca-test-${SLUG} (feat/${SLUG} @ ${sha:0:10})"
  local falha_etapa=""
  if ! docker compose -p "biblioteca-test-${SLUG}" -f "$COMPOSE_PATH" build; then
    falha_etapa="build das imagens"
  elif ! docker compose -p "biblioteca-test-${SLUG}" -f "$COMPOSE_PATH" up -d; then
    falha_etapa="compose up"
  elif ! wait_http "http://127.0.0.1:${PORTA_API}/api/auth/me" 40 "api-${SLUG}"; then
    falha_etapa="health da API (porta ${PORTA_API})"
  elif ! wait_http_200 "http://127.0.0.1:${PORTA_FRONT}/health" 30 "front-${SLUG}"; then
    falha_etapa="health do front (porta ${PORTA_FRONT})"
  fi
  if [ -n "$falha_etapa" ]; then
    log "falha em ${falha_etapa} — derrubando somente o projeto biblioteca-test-${SLUG}"
    docker compose -p "biblioteca-test-${SLUG}" -f "$COMPOSE_PATH" down -v --remove-orphans >/dev/null 2>&1 || true
    fail "ambiente de testes não subiu (${falha_etapa})"
  fi

  # 6) Sucesso: URLs do ambiente (registro em ambiente_teste_url pelo motor).
  log "ambiente de testes pronto: projeto biblioteca-test-${SLUG}, worktree ${WORKTREE_DIR}"
  echo "URL_FRONT=http://host.docker.internal:${PORTA_FRONT}/"
  echo "URL_API=http://host.docker.internal:${PORTA_API}/"
  echo "OK front=http://127.0.0.1:${PORTA_FRONT}/ api=http://127.0.0.1:${PORTA_API}/ compose=biblioteca-test-${SLUG} sha=${sha}"
}

# ---------------------------------------------------------------------------
# DOWN
# ---------------------------------------------------------------------------

# Containers do projeto dedicado (nunca lista geral sem filtro de label).
containers_do_projeto() {
  docker ps -aq --filter "label=com.docker.compose.project=biblioteca-test-${SLUG}" 2>/dev/null || true
}

cmd_down() {
  [ "$#" -eq 1 ] || usage
  SLUG="$1"
  validar_slug "$SLUG"

  AMBIENTE_ROOT="$(resolver_ambiente_root)"
  AMBIENTE_DIR="${AMBIENTE_ROOT}/${SLUG}"
  COMPOSE_PATH="${AMBIENTE_DIR}/compose.yml"

  if [ -f "$COMPOSE_PATH" ]; then
    if ! docker compose -p "biblioteca-test-${SLUG}" -f "$COMPOSE_PATH" down -v --remove-orphans; then
      # Idempotência: down pode falhar porque o projeto já não existe —
      # confirma pela label e só então trata como sucesso.
      if [ -z "$(containers_do_projeto)" ]; then
        log "compose down reportou falha, mas não há containers de biblioteca-test-${SLUG} — seguindo (idempotente)"
      else
        fail "falha ao derrubar biblioteca-test-${SLUG} (containers ainda ativos)"
      fi
    fi
  else
    local sobra
    sobra="$(containers_do_projeto)"
    if [ -n "$sobra" ]; then
      log "compose gerado ausente em ${COMPOSE_PATH} — removendo resquícios do próprio projeto"
      local cid nome
      for cid in $sobra; do
        nome="$(docker inspect -f '{{.Name}}' "$cid" 2>/dev/null || true)"
        nome="${nome#/}"
        # Guarda R5: só remove container cujo nome começa com biblioteca-test-.
        case "$nome" in
          biblioteca-test-*) docker rm -f "$nome" >/dev/null || fail "falha ao remover ${nome}" ;;
          *) log "aviso: container '${nome}' NÃO pertence ao prefixo biblioteca-test- — intocável (R5)" ;;
        esac
      done
    else
      log "projeto biblioteca-test-${SLUG} inexistente — nada a derrubar (idempotente)"
    fi
  fi

  # Worktree do ambiente (sempre fora do checkout) — remover a pasta dedicada.
  # A remoção registrada acontece pelo repositório principal (descoberto pelo
  # git-common-dir do próprio worktree); `rm -rf` + `prune` cobrem o restante.
  local repo_main=""
  if [ -e "${AMBIENTE_DIR}/src/.git" ]; then
    local common
    common="$(git -C "${AMBIENTE_DIR}/src" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
    if [ -n "$common" ]; then
      repo_main="$(dirname "$common")"
      git -C "$repo_main" worktree remove --force "${AMBIENTE_DIR}/src" >/dev/null 2>&1 || true
    fi
  fi
  if [ -d "$AMBIENTE_DIR" ]; then
    rm -rf "$AMBIENTE_DIR"
  fi
  if [ -n "$repo_main" ]; then
    git -C "$repo_main" worktree prune >/dev/null 2>&1 || true
  fi
  echo "OK ambiente biblioteca-test-${SLUG} derrubado"
}

# ---------------------------------------------------------------------------
# Dispatch
# ---------------------------------------------------------------------------

main() {
  local cmd="${1:-}"
  case "$cmd" in
    up) shift; cmd_up "$@" ;;
    down) shift; cmd_down "$@" ;;
    *) usage ;;
  esac
}

main "$@"
