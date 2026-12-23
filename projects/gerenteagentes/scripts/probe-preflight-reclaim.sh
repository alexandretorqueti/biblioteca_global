#!/usr/bin/env bash
# probe-preflight-reclaim.sh — SONDA MANUAL (opt-in) do preflight de slots (M2).
#
# Prova CONTROLADA e NÃO-DESTRUTIVA do comportamento de preflight_target_slots()
# (scripts/deploy-blue-green.sh) contra o Docker REAL do host:
#   ramo A: SEM --reclaim → rc != 0 e diagnóstico nomeado (container, projeto,
#           porta, criado_em) da intrusa fake; a intrusa NÃO é parada/removida.
#   ramo B: COM RECLAIM_SLOTS=1 (via --reclaim parseado pelo bloco real de flags)
#           → intrusa parada e removida, portas sintéticas liberadas, rc = 0.
#
# A sonda é OPT-IN MANUAL: nenhum caminho automático (motor, deploy.sh, compose,
# cron) a invoca. Ela NÃO usa as portas reais dos slots blue/green
# (3003/3004/3010/3011/5174/5175) — usa portas sintéticas ALTAS (default
# 13004/13011/15175, sobreponíveis por PROBE_SYNTH_*_PORT) — e só remove
# containers cujo nome é criado por ela mesma (probe-preflight-reclaim-intrusa-<pid>),
# sempre via trap EXIT (inclusive em falha). Snapshots 'docker ps' do par
# biblioteca-blue/biblioteca-green são comparados antes/depois para provar que a
# sonda não toca a stack real.
#
# Uso (no host de docker, com o script na mesma pasta do deploy-blue-green.sh):
#   bash projects/gerenteagentes/scripts/probe-preflight-reclaim.sh
# Requer: bash, docker com daemon acessível, ss (iproute2), imagem local
# nginx:latest (ou PROBE_INTRUDER_IMAGE apontando para uma imagem local).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_SCRIPT="${PROBE_DEPLOY_SCRIPT:-$SCRIPT_DIR/deploy-blue-green.sh}"
INTRUDER_IMAGE="${PROBE_INTRUDER_IMAGE:-nginx:latest}"
SYNTH_API_PORT="${PROBE_SYNTH_API_PORT:-13004}"
SYNTH_MOTOR_PORT="${PROBE_SYNTH_MOTOR_PORT:-13011}"
SYNTH_WEB_PORT="${PROBE_SYNTH_WEB_PORT:-15175}"
REAL_SLOT_PORTS="3003 3004 3010 3011 5174 5175"
RECLAIM_PROJECT="probe-preflight-reclaim"
CONTAINER_NAME="probe-preflight-reclaim-intrusa-$$"

# Mesmos marcadores/padrões do harness motor-v3/test/deploy-blue-green-preflight-slots.test.ts.
FLAGS_START_MARKER='# >>> preflight-flags (M2) >>>'
FLAGS_END_MARKER='# <<< preflight-flags (M2) <<<'

TMPDIR_PROBE="$(mktemp -d "${TMPDIR:-/tmp}/probe-preflight-reclaim.XXXXXX")"
STARTED_AT=""
SNAPSHOT_BEFORE=""

log() { echo "[probe] $*"; }

cleanup() {
  local rc=$?
  set +e
  echo "[probe] ---- cleanup ----"
  if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -Fx "$CONTAINER_NAME" >/dev/null; then
    if docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1; then
      echo "[probe] cleanup: container $CONTAINER_NAME removido"
    else
      echo "[probe] cleanup: FALHA ao remover container $CONTAINER_NAME" >&2
      [ "$rc" -eq 0 ] && rc=1
    fi
  else
    echo "[probe] cleanup: container $CONTAINER_NAME já ausente (nada a remover)"
  fi
  rm -rf "$TMPDIR_PROBE"
  echo "[probe] cleanup: diretório temporário $TMPDIR_PROBE removido"
  if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -E '^probe-preflight-reclaim' >/dev/null; then
    echo "[probe] cleanup: FALHA — artefatos da sonda permanecem no host:" >&2
    docker ps -a --format '{{.Names}}' | grep '^probe-preflight-reclaim' >&2
    [ "$rc" -eq 0 ] && rc=1
  else
    echo "[probe] cleanup: nenhum artefato da sonda permanece no host"
  fi
  exit "$rc"
}
trap cleanup EXIT

fail() {
  echo "[probe] FALHA: $*" >&2
  exit 1
}

# ---------------------------------------------------------------------------
# Extração do bloco de flags e da função — idêntica em critério ao harness.
# ---------------------------------------------------------------------------
extract_flags_block() {
  awk -v start="$FLAGS_START_MARKER" -v end="$FLAGS_END_MARKER" '
    {
      line = $0
      gsub(/^[[:space:]]+/, "", line)
      gsub(/[[:space:]]+$/, "", line)
    }
    line == start { inside = 1; next }
    inside && line == end { found = 1; exit }
    inside { print }
    END { if (!found) exit 3 }
  ' "$DEPLOY_SCRIPT"
}

extract_preflight_function() {
  awk '
    {
      line = $0
      gsub(/^[[:space:]]+/, "", line)
      gsub(/[[:space:]]+$/, "", line)
    }
    !inside && line ~ /^preflight_target_slots\(\)[[:space:]]*\{$/ { inside = 1 }
    inside { print }
    inside && line == "}" { found = 1; exit }
    END { if (!found) exit 3 }
  ' "$DEPLOY_SCRIPT"
}

snapshot_pair() {
  docker ps --format '{{.Names}}|{{.Image}}|{{.Ports}}|{{.Label "com.docker.compose.project"}}' \
    | awk -F'|' '$4 == "biblioteca-blue" || $4 == "biblioteca-green"' | sort
}

port_holders_docker() {
  docker ps -q --filter "publish=$1"
}

port_busy_ss() {
  ss -ltnH 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$1$"
}

assert_synth_ports_free() {
  local p busy=""
  for p in "$SYNTH_API_PORT" "$SYNTH_MOTOR_PORT" "$SYNTH_WEB_PORT"; do
    if [ -n "$(port_holders_docker "$p")" ]; then
      busy="$busy docker:publish=$p"
    fi
    if port_busy_ss "$p"; then
      busy="$busy ss=:$p"
    fi
  done
  if [ -n "$busy" ]; then
    echo "[probe] portas sintéticas ocupadas:$busy" >&2
    return 1
  fi
  return 0
}

# ---------------------------------------------------------------------------
# Pré-requisitos
# ---------------------------------------------------------------------------
log "sonda manual do preflight (M2) --reclaim — $(date -Iseconds) — host=$(hostname)"
command -v docker >/dev/null 2>&1 || fail "docker ausente do PATH"
[ -f "$DEPLOY_SCRIPT" ] || fail "deploy-blue-green.sh não encontrado em $DEPLOY_SCRIPT"
log "deploy-blue-green.sh: $DEPLOY_SCRIPT sha256=$(sha256sum "$DEPLOY_SCRIPT" | cut -d' ' -f1)"
docker image inspect "$INTRUDER_IMAGE" >/dev/null 2>&1 \
  || fail "imagem $INTRUDER_IMAGE ausente localmente (a sonda não puxa da rede; use PROBE_INTRUDER_IMAGE com imagem local)"

# Invariante 1: portas sintéticas NUNCA podem coincidir com as portas reais dos slots.
for p in "$SYNTH_API_PORT" "$SYNTH_MOTOR_PORT" "$SYNTH_WEB_PORT"; do
  for rp in $REAL_SLOT_PORTS; do
    if [ "$p" = "$rp" ]; then
      fail "porta sintética $p coincide com porta real de slot ($REAL_SLOT_PORTS) — a sonda nunca usa slots reais"
    fi
  done
done
if [ "$SYNTH_API_PORT" = "$SYNTH_MOTOR_PORT" ] || [ "$SYNTH_API_PORT" = "$SYNTH_WEB_PORT" ] \
  || [ "$SYNTH_MOTOR_PORT" = "$SYNTH_WEB_PORT" ]; then
  fail "portas sintéticas precisam ser distintas ($SYNTH_API_PORT/$SYNTH_MOTOR_PORT/$SYNTH_WEB_PORT)"
fi
log "portas-alvo da sonda (sintéticas, fora dos slots): API=$SYNTH_API_PORT MOTOR=$SYNTH_MOTOR_PORT WEB=$SYNTH_WEB_PORT"

# Invariante 2: nada de container da sonda pré-existente.
if docker ps -a --format '{{.Names}}' | grep -E '^probe-preflight-reclaim-intrusa-' >/dev/null; then
  fail "já existe container probe-preflight-reclaim-intrusa-* no host (sonda anterior não limpa?)"
fi

# Invariante 3: portas sintéticas livres antes de qualquer ação.
assert_synth_ports_free || fail "portas sintéticas já ocupadas antes da sonda — abortando sem tocar em ninguém"

# ---------------------------------------------------------------------------
# Extração (bloco de flags + função) — arquivos temporários
# ---------------------------------------------------------------------------
extract_flags_block > "$TMPDIR_PROBE/flags-block.sh" \
  || fail "marcadores do bloco preflight-flags não encontrados em $DEPLOY_SCRIPT"
extract_preflight_function > "$TMPDIR_PROBE/preflight-func.sh" \
  || fail "função preflight_target_slots() não encontrada em $DEPLOY_SCRIPT"
[ -s "$TMPDIR_PROBE/flags-block.sh" ] || fail "bloco de flags extraído vazio"
[ -s "$TMPDIR_PROBE/preflight-func.sh" ] || fail "função preflight_target_slots extraída vazia"
grep -q '^preflight_target_slots()' "$TMPDIR_PROBE/preflight-func.sh" \
  || fail "arquivo extraído não começa na função preflight_target_slots()"
log "extraídos: flags ($(wc -l < "$TMPDIR_PROBE/flags-block.sh") linhas) e função preflight_target_slots ($(wc -l < "$TMPDIR_PROBE/preflight-func.sh") linhas)"

cat > "$TMPDIR_PROBE/driver.sh" <<'DRIVER'
set -euo pipefail
# Flags reais do script (parsing --reclaim incluso) + posicionais canônicos.
source "$FLAGS_FILE" "$@"
source "$FUNC_FILE"
# Slot-alvo do preflight com portas SINTÉTICAS (nunca as reais do par).
target="green"
NEW_PROJECT="biblioteca-green"
NEW_API_PORT="$SYNTH_API_PORT"
NEW_MOTOR_PORT="$SYNTH_MOTOR_PORT"
NEW_WEB_PORT="$SYNTH_WEB_PORT"
echo "[probe][driver] target=$target projeto=$NEW_PROJECT portas=$NEW_API_PORT/$NEW_MOTOR_PORT/$NEW_WEB_PORT RECLAIM_SLOTS=$RECLAIM_SLOTS"
preflight_target_slots
DRIVER

run_driver() {
  local out="$1" err="$2"
  shift 2
  set +e
  FLAGS_FILE="$TMPDIR_PROBE/flags-block.sh" \
  FUNC_FILE="$TMPDIR_PROBE/preflight-func.sh" \
  SYNTH_API_PORT="$SYNTH_API_PORT" \
  SYNTH_MOTOR_PORT="$SYNTH_MOTOR_PORT" \
  SYNTH_WEB_PORT="$SYNTH_WEB_PORT" \
    bash "$TMPDIR_PROBE/driver.sh" "$@" >"$out" 2>"$err"
  local rc=$?
  set -e
  return "$rc"
}

# ---------------------------------------------------------------------------
# Snapshot do par blue/green ANTES (prova de não-destrutividade)
# ---------------------------------------------------------------------------
SNAPSHOT_BEFORE="$(snapshot_pair)"
log "---- snapshot do par blue/green ANTES ----"
if [ -n "$SNAPSHOT_BEFORE" ]; then echo "$SNAPSHOT_BEFORE"; else echo "(nenhum container do par em execução)"; fi

# ---------------------------------------------------------------------------
# Intrusa fake: container descartável com label de projeto FORA do par,
# prendendo as três portas sintéticas.
# ---------------------------------------------------------------------------
log "---- criando intrusa fake $CONTAINER_NAME (imagem $INTRUDER_IMAGE, projeto $RECLAIM_PROJECT) ----"
docker run -d --pull=never \
  --name "$CONTAINER_NAME" \
  --label "com.docker.compose.project=$RECLAIM_PROJECT" \
  --label "com.docker.compose.service=probe-intrusa" \
  -p "$SYNTH_API_PORT:80" -p "$SYNTH_MOTOR_PORT:80" -p "$SYNTH_WEB_PORT:80" \
  "$INTRUDER_IMAGE" >/dev/null
STARTED_AT="$(docker inspect -f '{{.State.StartedAt}}' "$CONTAINER_NAME")"
log "intrusa criada: $CONTAINER_NAME criado_em=$STARTED_AT"
for p in "$SYNTH_API_PORT" "$SYNTH_MOTOR_PORT" "$SYNTH_WEB_PORT"; do
  holders="$(port_holders_docker "$p")"
  [ -n "$holders" ] || fail "intrusa criada mas a porta $p não aparece publicada em docker ps"
  log "porta $p publicada pelo container: $holders"
done

# Injeção de falha para provar o cleanup (trap EXIT) com a intrusa VIVA: a
# sonda aborta com rc=1 e o trap precisa remover o container criado.
if [ "${PROBE_FAIL_AFTER_CREATE:-0}" = "1" ]; then
  echo "[probe] FALHA: falha injetada (PROBE_FAIL_AFTER_CREATE=1) após a criação da intrusa" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# RAMO A — SEM --reclaim: falha imediata com diagnóstico nomeado, sem tocar na intrusa
# ---------------------------------------------------------------------------
log "==== ramo A: SEM --reclaim (esperado rc!=0, diagnóstico nomeado, intrusa intacta) ===="
if run_driver "$TMPDIR_PROBE/a.out" "$TMPDIR_PROBE/a.err" /probe-repo; then
  rc_a=0
else
  rc_a=$?
fi
log "---- ramo A stdout ----"; cat "$TMPDIR_PROBE/a.out"
log "---- ramo A stderr ----"; cat "$TMPDIR_PROBE/a.err"
log "---- ramo A rc=$rc_a ----"

[ "$rc_a" -ne 0 ] || fail "ramo A: preflight SEM --reclaim retornou rc=0 com intrusa nas portas"
grep -Fq "intruso: container $CONTAINER_NAME" "$TMPDIR_PROBE/a.err" \
  || fail "ramo A: diagnóstico sem o nome do container intruso"
grep -Fq "projeto=$RECLAIM_PROJECT" "$TMPDIR_PROBE/a.err" \
  || fail "ramo A: diagnóstico sem o projeto da intrusa"
grep -Fq "porta $SYNTH_API_PORT" "$TMPDIR_PROBE/a.err" \
  || fail "ramo A: diagnóstico sem a porta da intrusa"
grep -Fq "criado_em $STARTED_AT" "$TMPDIR_PROBE/a.err" \
  || fail "ramo A: diagnóstico sem criado_em=$STARTED_AT da intrusa"
grep -Fq "FALHA: portas-alvo do slot green" "$TMPDIR_PROBE/a.err" \
  || fail "ramo A: linha de FALHA do preflight ausente"
grep -Fq -- "--reclaim" "$TMPDIR_PROBE/a.err" \
  || fail "ramo A: diagnóstico não menciona --reclaim (opt-in manual)"
docker ps --format '{{.Names}}' | grep -Fx "$CONTAINER_NAME" >/dev/null \
  || fail "ramo A: intrusa foi removida SEM --reclaim (comportamento destrutivo indevido)"
log "ramo A OK: rc=$rc_a, diagnóstico nomeado presente, intrusa permanece em execução"

# ---------------------------------------------------------------------------
# RAMO B — COM --reclaim (parseado pelo bloco real de flags): limpa e segue
# ---------------------------------------------------------------------------
log "==== ramo B: COM --reclaim (esperado rc=0, intrusa parada+removida, portas livres) ===="
if run_driver "$TMPDIR_PROBE/b.out" "$TMPDIR_PROBE/b.err" --reclaim /probe-repo; then
  rc_b=0
else
  rc_b=$?
fi
log "---- ramo B stdout ----"; cat "$TMPDIR_PROBE/b.out"
log "---- ramo B stderr ----"; cat "$TMPDIR_PROBE/b.err"
log "---- ramo B rc=$rc_b ----"

[ "$rc_b" -eq 0 ] || fail "ramo B: preflight COM --reclaim retornou rc=$rc_b (esperado 0)"
grep -Fq "reclaim: parando $CONTAINER_NAME (projeto $RECLAIM_PROJECT, porta $SYNTH_API_PORT, criado_em $STARTED_AT)" "$TMPDIR_PROBE/b.out" \
  || fail "ramo B: linha nomeada de reclaim ausente/divergente"
grep -Fq "[deploy-blue-green][preflight] portas-alvo do slot green livres para biblioteca-green" "$TMPDIR_PROBE/b.out" \
  || fail "ramo B: preflight não concluiu portas livres após reclaim"
grep -Fq "RECLAIM_SLOTS=1" "$TMPDIR_PROBE/b.out" \
  || fail "ramo B: parsing real de --reclaim não ativou RECLAIM_SLOTS=1"

if docker ps -a --format '{{.Names}}' | grep -Fx "$CONTAINER_NAME" >/dev/null; then
  fail "ramo B: intrusa ainda existe (docker ps -a) após --reclaim"
fi
log "ramo B: container $CONTAINER_NAME ausente de 'docker ps -a' após o reclaim"
assert_synth_ports_free || fail "ramo B: portas sintéticas não liberadas após o reclaim"
log "ramo B: portas sintéticas livres (docker ps --filter publish e ss -ltn sem listeners)"
for p in "$SYNTH_API_PORT" "$SYNTH_MOTOR_PORT" "$SYNTH_WEB_PORT"; do
  log "  porta $p: docker ps=$( [ -n "$(port_holders_docker "$p")" ] && echo OCUPADA || echo livre ) ss=$(ss -ltnH 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$p$" && echo OCUPADA || echo livre)"
done

# ---------------------------------------------------------------------------
# Prova de não-destrutividade: snapshot do par blue/green ANTES == DEPOIS
# ---------------------------------------------------------------------------
SNAPSHOT_AFTER="$(snapshot_pair)"
log "---- snapshot do par blue/green DEPOIS ----"
if [ -n "$SNAPSHOT_AFTER" ]; then echo "$SNAPSHOT_AFTER"; else echo "(nenhum container do par em execução)"; fi
[ "$SNAPSHOT_BEFORE" = "$SNAPSHOT_AFTER" ] \
  || fail "snapshot do par blue/green mudou durante a sonda (destrutividade indevida)"
log "não-destrutividade OK: containers do par blue/green idênticos antes/depois ($(printf '%s\n' "$SNAPSHOT_BEFORE" | wc -l) linha(s))"
log "nenhuma porta de slot foi usada: portas da sonda=$SYNTH_API_PORT/$SYNTH_MOTOR_PORT/$SYNTH_WEB_PORT; ports do par={$REAL_SLOT_PORTS}"

log "==== SONDA OK: sem --reclaim => rc!=0 com diagnóstico nomeado; com --reclaim => limpeza + rc=0; par intocado ===="
