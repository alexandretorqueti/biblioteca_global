#!/usr/bin/env bash
# Teste funcional da materialização de projects/gerenteagentes/motor-v3/node_modules
# do host no deploy-blue-green.sh (incidente deploy-651691b3, 2026-12-03: o
# npm ci interrompido esvaziou o node_modules próprio do motor-v3; o bind-mount
# escondia o da imagem, o Motor não resolvia 'amqplib' e o slot novo entrava em
# crash loop -> lote marcado como falho sem reparo do host).
#
# Estratégia idêntica à do teste da raiz: extrair APENAS a função
# materialize_motor_v3_node_modules do script real e rodá-la com `docker`
# mockado. Cobre os três critérios:
#   1. motor-v3/node_modules ausente             -> materializa a imagem
#   2. motor-v3/node_modules presente e vazio    -> materializa a imagem
#   3. motor-v3/node_modules presente e saudável -> NÃO toca, apenas loga
set -uo pipefail

SCRIPT="${1:-$(cd "$(dirname "$0")/.." && pwd)/deploy-blue-green.sh}"
[ -f "$SCRIPT" ] || { echo "FALHA: script não encontrado: $SCRIPT" >&2; exit 1; }

FN_SRC="$(awk '/^materialize_motor_v3_node_modules\(\) \{/{flag=1} flag{print} flag && /^\}$/{exit}' "$SCRIPT")"
[ -n "$FN_SRC" ] || { echo "FALHA: função materialize_motor_v3_node_modules não encontrada em $SCRIPT" >&2; exit 1; }

pass=0
fail=0
check() { # check <desc> <rc>  (rc 0 = ok)
  if [ "$2" -eq 0 ]; then
    echo "  OK   - $1"
    pass=$((pass + 1))
  else
    echo "  FAIL - $1" >&2
    fail=$((fail + 1))
  fi
}

# run_case <absent|empty|healthy> -> imprime o diretório de trabalho do caso
run_case() {
  local modo="$1" work docker_log fake_src mdir
  work="$(mktemp -d)"
  docker_log="$work/docker.log"
  fake_src="$work/fake_motor_nm"
  mkdir -p "$fake_src/amqplib/lib"
  echo "module.exports = {}" > "$fake_src/amqplib/lib/connection.js"
  echo "pkg" > "$fake_src/amqplib/package.json"
  echo "{}" > "$fake_src/.package-lock.json"
  mdir="$work/projects/gerenteagentes/motor-v3/node_modules"

  case "$modo" in
    absent) ;;
    empty) mkdir -p "$mdir" ;;
    healthy)
      mkdir -p "$mdir/pacote-sadio"
      echo "sentinela" > "$mdir/pacote-sadio/arquivo.js"
      # O critério de preservação exige o marcador npm (desde 83092a9a);
      # sem ele o caso "saudável" era materializado e o teste falhava.
      echo "{}" > "$mdir/.package-lock.json"
      ;;
    healthy-lock-matching|healthy-lock-stale|healthy-lock-nofp)
      mkdir -p "$mdir/pacote-sadio"
      echo "sentinela" > "$mdir/pacote-sadio/arquivo.js"
      echo "{}" > "$mdir/.package-lock.json"
      echo '{"lockfileVersion":3,"packages":{}}' > "$work/projects/gerenteagentes/motor-v3/package-lock.json"
      if [ "$modo" = "healthy-lock-matching" ]; then
        sha256sum "$work/projects/gerenteagentes/motor-v3/package-lock.json" | cut -d' ' -f1 > "$mdir/.deploy-lock.sha256"
      elif [ "$modo" = "healthy-lock-stale" ]; then
        echo "0000000000000000000000000000000000000000000000000000000000000000" > "$mdir/.deploy-lock.sha256"
      fi
      ;;
  esac

  (
    set -e
    cd "$work"
    eval "$FN_SRC"
    DOCKER_LOG="$docker_log"
    FAKE_SRC="$fake_src"
    # shellcheck disable=SC2317 # mock invocado indiretamente pela função testada
    docker() {
      echo "docker $*" >> "$DOCKER_LOG"
      case "$1" in
        cp) (cd "$FAKE_SRC" && tar cf - .) ;;
        *)  return 0 ;;
      esac
    }
    materialize_motor_v3_node_modules "slot-teste-api:latest" "green"
  ) > "$work/out.log" 2>&1 || echo "EXEC_ERROR_rc=$?" >> "$work/out.log"

  echo "$work"
}

# --- Caso 1: motor-v3/node_modules ausente -----------------------------------
work="$(run_case absent)"
out="$(cat "$work/out.log")"
echo "Caso 1 (motor-v3 node_modules ausente):"
printf '%s\n' "$out" | sed 's/^/    | /'
grep -q "docker cp" "$work/docker.log" 2>/dev/null; check "docker cp executado" $?
grep -q "docker cp .*:/app/projects/gerenteagentes/motor-v3/node_modules/\." "$work/docker.log" 2>/dev/null
check "docker cp usa o caminho /app/projects/gerenteagentes/motor-v3/node_modules/. da imagem" $?
[ -f "$work/projects/gerenteagentes/motor-v3/node_modules/amqplib/lib/connection.js" ]; check "conteúdo da imagem extraído (amqplib presente)" $?
printf '%s\n' "$out" | grep -qF "[deploy-blue-green] motor-v3 node_modules do host materializado a partir da imagem green"; check "log canônico de materialização" $?
grep -qE "^docker rm biblioteca-global-motor-v3-node-modules-" "$work/docker.log" 2>/dev/null; check "container temporário removido (docker rm)" $?
rm -rf "$work"

# --- Caso 2: presente porém vazio (cenário exato do incidente) ---------------
work="$(run_case empty)"
out="$(cat "$work/out.log")"
echo "Caso 2 (motor-v3 node_modules vazio):"
grep -q "docker cp" "$work/docker.log" 2>/dev/null; check "docker cp executado" $?
[ -f "$work/projects/gerenteagentes/motor-v3/node_modules/amqplib/package.json" ]; check "amqplib da imagem disponível no host" $?
printf '%s\n' "$out" | grep -qF "[deploy-blue-green] motor-v3 node_modules do host materializado a partir da imagem green"; check "log canônico de materialização" $?
rm -rf "$work"

# --- Caso 3: saudável (não sobrescrever) --------------------------------------
work="$(run_case healthy)"
out="$(cat "$work/out.log")"
echo "Caso 3 (motor-v3 node_modules saudável):"
if grep -q "docker cp" "$work/docker.log" 2>/dev/null; then rc=1; else rc=0; fi
check "NÃO executou docker cp" $rc
[ "$(cat "$work/projects/gerenteagentes/motor-v3/node_modules/pacote-sadio/arquivo.js" 2>/dev/null)" = "sentinela" ]; check "conteúdo original preservado" $?
printf '%s\n' "$out" | grep -qF "[deploy-blue-green] motor-v3 node_modules do host ja presente (2 itens); preservando"; check "log de preservação com contagem de itens" $?
if printf '%s\n' "$out" | grep -q "EXEC_ERROR"; then rc=1; else rc=0; fi
check "função terminou com sucesso no caso saudável" $rc
rm -rf "$work"

# --- Caso 4: lock próprio + fingerprint correspondente -> preserva -----------
work="$(run_case healthy-lock-matching)"
out="$(cat "$work/out.log")"
echo "Caso 4 (motor-v3 saudável + fingerprint do lock correspondente):"
if grep -q "docker cp" "$work/docker.log" 2>/dev/null; then rc=1; else rc=0; fi
check "NÃO executou docker cp" $rc
[ "$(cat "$work/projects/gerenteagentes/motor-v3/node_modules/pacote-sadio/arquivo.js" 2>/dev/null)" = "sentinela" ]; check "conteúdo original preservado" $?
rm -rf "$work"

# --- Caso 5: fingerprint divergente -> materializa (deploy-4db941e7) ---------
work="$(run_case healthy-lock-stale)"
out="$(cat "$work/out.log")"
echo "Caso 5 (motor-v3 com marcador mas fingerprint divergente do lock):"
grep -q "docker cp" "$work/docker.log" 2>/dev/null; check "executou docker cp (materializou)" $?
[ -f "$work/projects/gerenteagentes/motor-v3/node_modules/amqplib/lib/connection.js" ]; check "conteúdo da imagem materializado (amqplib)" $?
printf '%s\n' "$out" | grep -qF "ALERTA NM: motor-v3 node_modules nao corresponde ao package-lock.json atual"; check "log de fingerprint divergente" $?
[ "$(cat "$work/projects/gerenteagentes/motor-v3/node_modules/.deploy-lock.sha256" 2>/dev/null)" = "$(sha256sum "$work/projects/gerenteagentes/motor-v3/package-lock.json" | cut -d' ' -f1)" ]; check "fingerprint atualizado após materializar" $?
rm -rf "$work"

# --- Caso 6: lock próprio + fingerprint ausente -> materializa ---------------
work="$(run_case healthy-lock-nofp)"
out="$(cat "$work/out.log")"
echo "Caso 6 (motor-v3 com marcador mas SEM fingerprint — legado):"
grep -q "docker cp" "$work/docker.log" 2>/dev/null; check "executou docker cp (materializou)" $?
[ -f "$work/projects/gerenteagentes/motor-v3/node_modules/.deploy-lock.sha256" ]; check "fingerprint gravado após materializar" $?
rm -rf "$work"

echo "Resultado: $pass ok, $fail falhas"
if [ "$fail" -eq 0 ]; then echo "PASSOU"; else echo "FALHOU" >&2; exit 1; fi
