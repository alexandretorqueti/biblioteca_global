#!/usr/bin/env bash
# Teste funcional do trecho de materialização de node_modules do host
# adicionado ao deploy-blue-green.sh (incidente 2026-12-03: node_modules do
# checkout esvaziado por npm ci interrompido -> drizzle-kit ausente no
# bind-mount -> crash loop da API nova).
#
# Estratégia: extrair APENAS a função materialize_host_node_modules do script
# real (sem executar o fluxo principal) e rodá-la com `docker` mockado via
# função bash. Cobre os três critérios:
#   1. node_modules ausente             -> materializa a imagem
#   2. node_modules presente e vazio    -> materializa a imagem
#   3. node_modules presente e saudável -> NÃO toca, apenas loga preservação
set -uo pipefail

SCRIPT="${1:-$(cd "$(dirname "$0")/.." && pwd)/deploy-blue-green.sh}"
[ -f "$SCRIPT" ] || { echo "FALHA: script não encontrado: $SCRIPT" >&2; exit 1; }

# Extrai a função do script real (da definição até o fechamento na coluna 0).
FN_SRC="$(awk '/^materialize_host_node_modules\(\) \{/{flag=1} flag{print} flag && /^\}$/{exit}' "$SCRIPT")"
[ -n "$FN_SRC" ] || { echo "FALHA: função materialize_host_node_modules não encontrada em $SCRIPT" >&2; exit 1; }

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
  local modo="$1" work docker_log fake_src
  work="$(mktemp -d)"
  docker_log="$work/docker.log"
  fake_src="$work/fake_img_nm"
  mkdir -p "$fake_src/drizzle-kit/bin"
  echo "binario" > "$fake_src/drizzle-kit/bin/drizzle-kit"

  case "$modo" in
    absent) ;;
    empty) mkdir -p "$work/node_modules" ;;
    healthy)
      mkdir -p "$work/node_modules/pacote-sadio"
      echo "sentinela" > "$work/node_modules/pacote-sadio/arquivo.js"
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
    materialize_host_node_modules "slot-teste-api:latest" "green"
  ) > "$work/out.log" 2>&1 || echo "EXEC_ERROR_rc=$?" >> "$work/out.log"

  echo "$work"
}

# --- Caso 1: node_modules ausente ------------------------------------------
work="$(run_case absent)"
out="$(cat "$work/out.log")"
echo "Caso 1 (node_modules ausente):"
printf '%s\n' "$out" | sed 's/^/    | /'
grep -q "docker cp" "$work/docker.log" 2>/dev/null; check "docker cp executado" $?
[ -f "$work/node_modules/drizzle-kit/bin/drizzle-kit" ]; check "conteúdo da imagem extraído (drizzle-kit presente)" $?
printf '%s\n' "$out" | grep -qF "[deploy-blue-green] node_modules do host materializado a partir da imagem green"; check "log canônico de materialização" $?
grep -qE "^docker rm biblioteca-global-node-modules-" "$work/docker.log" 2>/dev/null; check "container temporário removido (docker rm)" $?
rm -rf "$work"

# --- Caso 2: node_modules presente porém vazio (cenário do incidente) -------
work="$(run_case empty)"
out="$(cat "$work/out.log")"
echo "Caso 2 (node_modules vazio):"
grep -q "docker cp" "$work/docker.log" 2>/dev/null; check "docker cp executado" $?
[ -f "$work/node_modules/drizzle-kit/bin/drizzle-kit" ]; check "drizzle-kit da imagem disponível no host" $?
printf '%s\n' "$out" | grep -qF "[deploy-blue-green] node_modules do host materializado a partir da imagem green"; check "log canônico de materialização" $?
rm -rf "$work"

# --- Caso 3: node_modules saudável (não sobrescrever) ------------------------
work="$(run_case healthy)"
out="$(cat "$work/out.log")"
echo "Caso 3 (node_modules saudável):"
if grep -q "docker cp" "$work/docker.log" 2>/dev/null; then rc=1; else rc=0; fi
check "NÃO executou docker cp" $rc
[ "$(cat "$work/node_modules/pacote-sadio/arquivo.js" 2>/dev/null)" = "sentinela" ]; check "conteúdo original preservado" $?
printf '%s\n' "$out" | grep -qF "[deploy-blue-green] node_modules do host ja presente (1 itens); preservando"; check "log de preservação com contagem de itens" $?
if printf '%s\n' "$out" | grep -q "EXEC_ERROR"; then rc=1; else rc=0; fi
check "função terminou com sucesso no caso saudável" $rc
rm -rf "$work"

echo "Resultado: $pass ok, $fail falhas"
if [ "$fail" -eq 0 ]; then echo "PASSOU"; else echo "FALHOU" >&2; exit 1; fi
