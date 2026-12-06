#!/usr/bin/env bash
# Teste funcional do trecho de materialização de node_modules do host
# adicionado ao deploy-blue-green.sh (incidente 2026-12-03: npm ci
# interrompido esvaziou os node_modules do checkout -> bind-mount sem
# drizzle-kit/amqplib -> crash loop da API nova).
#
# Regressão coberta (batch deploy-651691b3): a 1ª versão checava só o
# node_modules da raiz; projects/gerenteagentes/motor-v3/node_modules ficou
# com restos de build (.vite) sem pacotes e o motor novo morreu por 'amqplib'
# ausente. A função atual descobre os node_modules da imagem (raiz +
# workspaces) e exige o marcador npm (.package-lock.json) para preservar.
#
# Estratégia: extrair APENAS a função materialize_host_node_modules do script
# real (sem executar o fluxo principal) e rodá-la com `docker` mockado via
# função bash. Critérios:
#   1. todos ausentes                -> materializa raiz + workspaces
#   2. todos presentes e vazios      -> materializa raiz + workspaces
#   3. todos saudáveis               -> NÃO copia nada, apenas preserva
#   4. raiz saudável + workspace sujo -> materializa só o workspace (651691b3)
set -uo pipefail

SCRIPT="${1:-$(cd "$(dirname "$0")/.." && pwd)/deploy-blue-green.sh}"
[ -f "$SCRIPT" ] || { echo "FALHA: script não encontrado: $SCRIPT" >&2; exit 1; }

# Extrai a função do script real (da definição até o fechamento na coluna 0).
FN_SRC="$(awk '/^materialize_host_node_modules\(\) \{/{flag=1} flag{print} flag && /^\}$/{exit}' "$SCRIPT")"
[ -n "$FN_SRC" ] || { echo "FALHA: função materialize_host_node_modules não encontrada em $SCRIPT" >&2; exit 1; }

MOTOR_REL="projects/gerenteagentes/motor-v3/node_modules"
CHAT_REL="projects/isa-chat/node_modules"

# Resíduo "de outro dono" precisa ser INAMOVÍVEL mesmo quando o teste roda as
# root (chmod não barra root). Usa chattr +i quando disponível; sem suporte,
# os casos de resíduo são PULADOS (nunca falha espúria).
chattr_ok=0
if command -v chattr >/dev/null 2>&1; then
  _probe=$(mktemp 2>/dev/null) && chattr +i "$_probe" 2>/dev/null && { chattr -i "$_probe" 2>/dev/null; chattr_ok=1; }
  rm -f "$_probe" 2>/dev/null || true
fi
#chmod 555 já barra um usuário NÃO-root (cenário do gate/host); chattr só é
# obrigatório quando o teste roda como root.
residue_ok=0
if [ "$(id -u)" != "0" ]; then residue_ok=1; elif [ "$chattr_ok" = "1" ]; then residue_ok=1; fi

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

# run_case <absent|empty|healthy|root-ok-motor-dirty> -> imprime o workdir
run_case() {
  local modo="$1" work docker_log fake_root fake_motor fake_chat extra_dir=""
  work="$(mktemp -d)"
  docker_log="$work/docker.log"
  fake_root="$work/fake_img_root"
  fake_motor="$work/fake_img_motor"
  mkdir -p "$fake_root/drizzle-kit/bin"
  echo "binario" > "$fake_root/drizzle-kit/bin/drizzle-kit"
  echo "{}" > "$fake_root/.package-lock.json"
  mkdir -p "$fake_motor/amqplib/lib"
  echo "{}" > "$fake_motor/.package-lock.json"
  echo "module" > "$fake_motor/amqplib/index.js"
  fake_chat="$work/fake_img_chat"
  mkdir -p "$fake_chat/isa-pkg"
  echo "{}" > "$fake_chat/.package-lock.json"
  echo "module" > "$fake_chat/isa-pkg/index.js"

  case "$modo" in
    absent) ;;
    empty)
      mkdir -p "$work/node_modules" "$work/$MOTOR_REL"
      ;;
    healthy)
      mkdir -p "$work/node_modules/pacote-sadio" "$work/$MOTOR_REL/pacote-sadio"
      echo "sentinela" > "$work/node_modules/pacote-sadio/arquivo.js"
      echo "sentinela" > "$work/$MOTOR_REL/pacote-sadio/arquivo.js"
      echo "{}" > "$work/node_modules/.package-lock.json"
      echo "{}" > "$work/$MOTOR_REL/.package-lock.json"
      ;;
    healthy-lock-matching|healthy-lock-stale|healthy-lock-nofp)
      # Regressão deploy-4db941e7 (2026-12-06): raiz com marcador npm mas
      # dependência nova no package-lock do checkout (@nestjs/swagger).
      mkdir -p "$work/node_modules/pacote-sadio" "$work/$MOTOR_REL/pacote-sadio"
      echo "sentinela" > "$work/node_modules/pacote-sadio/arquivo.js"
      echo "sentinela" > "$work/$MOTOR_REL/pacote-sadio/arquivo.js"
      echo "{}" > "$work/node_modules/.package-lock.json"
      echo "{}" > "$work/$MOTOR_REL/.package-lock.json"
      echo '{"lockfileVersion":3,"packages":{"node_modules/@nestjs/swagger":{}}}' > "$work/package-lock.json"
      if [ "$modo" = "healthy-lock-matching" ]; then
        sha256sum "$work/package-lock.json" | cut -d' ' -f1 > "$work/node_modules/.deploy-lock.sha256"
      elif [ "$modo" = "healthy-lock-stale" ]; then
        echo "0000000000000000000000000000000000000000000000000000000000000000" > "$work/node_modules/.deploy-lock.sha256"
      fi
      ;;
    root-ok-motor-dirty)
      # Cenário real do batch 651691b3: raiz restaurada e saudável; workspace
      # com restos de build (sem .package-lock.json, sem pacotes).
      mkdir -p "$work/node_modules/pacote-sadio" "$work/$MOTOR_REL/.vite-temp"
      echo "sentinela" > "$work/node_modules/pacote-sadio/arquivo.js"
      echo "{}" > "$work/node_modules/.package-lock.json"
      echo "resto" > "$work/$MOTOR_REL/.vite-temp/arquivo"
      ;;
    motor-foreign-residue)
      # Cenário real do batch deploy-83092a9a: workspace essencial (motor-v3)
      # com resíduo de OUTRO dono (conteúdo que rm -rf não remove) e sem
      # marcador npm. Antes o tar gravava em cima e abortava o deploy; agora a
      # extração vai para staging irmão e é promovida por rename(2).
      mkdir -p "$work/node_modules/pacote-sadio" "$work/$MOTOR_REL/residuo-externo"
      echo "sentinela" > "$work/node_modules/pacote-sadio/arquivo.js"
      echo "{}" > "$work/node_modules/.package-lock.json"
      echo "resto" > "$work/$MOTOR_REL/residuo-externo/arquivo"
      chmod 555 "$work/$MOTOR_REL/residuo-externo"
      [ "$chattr_ok" = "1" ] && chattr +i "$work/$MOTOR_REL/residuo-externo/arquivo" 2>/dev/null
      ;;
    workspace-untouchable)
      # Classe chat-universal do batch 83092a9a: workspace NÃO essencial com o
      # próprio destino inamovível (rm e rename falham). A função deve ALERTAR
      # e continuar — nunca abortar o lote.
      mkdir -p "$work/node_modules/pacote-sadio" "$work/$CHAT_REL/residuo"
      echo "sentinela" > "$work/node_modules/pacote-sadio/arquivo.js"
      echo "{}" > "$work/node_modules/.package-lock.json"
      echo "resto" > "$work/$CHAT_REL/residuo/arquivo"
      chmod 555 "$work/$CHAT_REL/residuo"
      [ "$chattr_ok" = "1" ] && chattr +i "$work/$CHAT_REL" 2>/dev/null
      extra_dir="$CHAT_REL"
      ;;
  esac

  (
    set -e
    cd "$work"
    eval "$FN_SRC"
    DOCKER_LOG="$docker_log"
    FAKE_ROOT="$fake_root"
    FAKE_MOTOR="$fake_motor"
    FAKE_CHAT="$fake_chat"
    CHAT_REL_PATH="$extra_dir"
    # shellcheck disable=SC2317 # mock invocado indiretamente pela função testada
    docker() {
      echo "docker $*" >> "$DOCKER_LOG"
      case "$1" in
        run)
          printf 'node_modules\n%s\n' "$MOTOR_REL"
          if [ -n "${CHAT_REL_PATH:-}" ]; then printf '%s\n' "$CHAT_REL_PATH"; fi
          ;;
        cp)
          case "$2" in
            *":/app/node_modules/."|*":./node_modules/.") (cd "$FAKE_ROOT" && tar cf - .) ;;
            *":/app/$MOTOR_REL/."|*":./$MOTOR_REL/.") (cd "$FAKE_MOTOR" && tar cf - .) ;;
            *":/app/$CHAT_REL/."|*":./$CHAT_REL/.") (cd "$FAKE_CHAT" && tar cf - .) ;;
            *) echo "docker-mock: cp inesperado: $*" >&2; return 1 ;;
          esac
          ;;
        *) return 0 ;;
      esac
    }
    materialize_host_node_modules "slot-teste-api:latest" "green"
  ) > "$work/out.log" 2>&1 || echo "EXEC_ERROR_rc=$?" >> "$work/out.log"

  echo "$work"
}

cp_count() { grep -c "docker cp" "$1" 2>/dev/null || true; }

# --- Caso 1: tudo ausente ----------------------------------------------------
work="$(run_case absent)"
out="$(cat "$work/out.log")"
echo "Caso 1 (node_modules ausentes):"
[ "$(cp_count "$work/docker.log")" -eq 2 ]; check "docker cp executado para raiz e workspace" $?
[ -f "$work/node_modules/drizzle-kit/bin/drizzle-kit" ]; check "conteúdo da raiz extraído (drizzle-kit)" $?
[ -f "$work/$MOTOR_REL/amqplib/index.js" ]; check "conteúdo do workspace extraído (amqplib)" $?
printf '%s\n' "$out" | grep -qF "[deploy-blue-green] node_modules do host materializado a partir da imagem green (node_modules)"; check "log canônico de materialização da raiz" $?
printf '%s\n' "$out" | grep -qF "[deploy-blue-green] node_modules do host materializado a partir da imagem green ($MOTOR_REL)"; check "log canônico de materialização do workspace" $?
grep -qE "^docker rm biblioteca-global-node-modules-" "$work/docker.log" 2>/dev/null; check "container temporário removido (docker rm)" $?
rm -rf "$work"

# --- Caso 2: presentes porém vazios (cenário do incidente) -------------------
work="$(run_case empty)"
out="$(cat "$work/out.log")"
echo "Caso 2 (node_modules vazios):"
[ "$(cp_count "$work/docker.log")" -eq 2 ]; check "docker cp executado para raiz e workspace" $?
[ -f "$work/node_modules/drizzle-kit/bin/drizzle-kit" ]; check "drizzle-kit da imagem disponível no host" $?
[ -f "$work/$MOTOR_REL/amqplib/index.js" ]; check "amqplib da imagem disponível no workspace" $?
printf '%s\n' "$out" | grep -qF "[deploy-blue-green] node_modules do host materializado a partir da imagem green"; check "log canônico de materialização" $?
rm -rf "$work"

# --- Caso 3: tudo saudável (não sobrescrever) ---------------------------------
work="$(run_case healthy)"
out="$(cat "$work/out.log")"
echo "Caso 3 (node_modules saudáveis):"
if grep -q "docker cp" "$work/docker.log" 2>/dev/null; then rc=1; else rc=0; fi
check "NÃO executou docker cp" $rc
[ "$(cat "$work/node_modules/pacote-sadio/arquivo.js" 2>/dev/null)" = "sentinela" ]; check "conteúdo da raiz preservado" $?
[ "$(cat "$work/$MOTOR_REL/pacote-sadio/arquivo.js" 2>/dev/null)" = "sentinela" ]; check "conteúdo do workspace preservado" $?
printf '%s\n' "$out" | grep -qF "[deploy-blue-green] node_modules do host ja presente (node_modules: 2 itens); preservando"; check "log de preservação da raiz" $?
printf '%s\n' "$out" | grep -qF "[deploy-blue-green] node_modules do host ja presente ($MOTOR_REL: 2 itens); preservando"; check "log de preservação do workspace" $?
if printf '%s\n' "$out" | grep -q "EXEC_ERROR"; then rc=1; else rc=0; fi
check "função terminou com sucesso no caso saudável" $rc
rm -rf "$work"

# --- Caso 4: regressão 651691b3 (raiz ok + workspace sujo) -------------------
work="$(run_case root-ok-motor-dirty)"
out="$(cat "$work/out.log")"
echo "Caso 4 (raiz saudável + workspace com restos sem marcador npm):"
[ "$(cp_count "$work/docker.log")" -eq 1 ]; check "docker cp executado APENAS para o workspace" $?
grep -q "docker cp .*:/app/$MOTOR_REL/." "$work/docker.log" 2>/dev/null; check "cp mirou o caminho do workspace" $?
[ "$(cat "$work/node_modules/pacote-sadio/arquivo.js" 2>/dev/null)" = "sentinela" ]; check "raiz intacta (não reescrita)" $?
[ -f "$work/$MOTOR_REL/amqplib/index.js" ]; check "amqplib materializado no workspace" $?
[ -f "$work/$MOTOR_REL/.package-lock.json" ]; check "marcador npm do workspace presente após materializar" $?
printf '%s\n' "$out" | grep -qF "node_modules do host ja presente (node_modules:"; check "raiz logada como preservada" $?
if printf '%s\n' "$out" | grep -q "EXEC_ERROR"; then rc=1; else rc=0; fi
check "função terminou com sucesso" $rc
rm -rf "$work"

# --- Caso 5: resíduo de outro dono em workspace essencial (83092a9a) ---------
if [ "$residue_ok" = "1" ]; then
work="$(run_case motor-foreign-residue)"
out="$(cat "$work/out.log")"
echo "Caso 5 (motor-v3 com resíduo de outro dono sem marcador):"
if printf '%s\n' "$out" | grep -q "EXEC_ERROR"; then rc=1; else rc=0; fi
check "função NÃO abortou (troca atômica por staging)" $rc
[ -f "$work/$MOTOR_REL/amqplib/index.js" ]; check "amqplib materializado por cima do resíduo" $?
[ -f "$work/$MOTOR_REL/.package-lock.json" ]; check "marcador npm presente após materializar" $?
[ ! -e "$work/$MOTOR_REL/residuo-externo" ]; check "resíduo antigo saiu do caminho promovido" $?
printf '%s\n' "$out" | grep -qF "node_modules do host materializado a partir da imagem green ($MOTOR_REL)"; check "log canônico de materialização do workspace" $?
[ "$(cat "$work/node_modules/pacote-sadio/arquivo.js" 2>/dev/null)" = "sentinela" ]; check "raiz saudável intacta" $?
chattr -R -i "$work" 2>/dev/null; chmod -R u+rwX "$work" 2>/dev/null; rm -rf "$work"

# --- Caso 6: destino inamovível em workspace não essencial (83092a9a) ---------
work="$(run_case workspace-untouchable)"
out="$(cat "$work/out.log")"
echo "Caso 6 (workspace não essencial com resíduo externo):"
if printf '%s\n' "$out" | grep -q "EXEC_ERROR"; then rc=1; else rc=0; fi
check "função NÃO abortou o lote por resíduo externo" $rc
printf '%s\n' "$out" | grep -q "ALERTA NM"; check "ALERTA NM visível no log" $?
# Estados válidos: (a) swap promoveu a imagem e vazou .nm-old com ALERTA; ou
# (b) destino realmente inamovível (root+chattr) e o host foi mantido intacto.
if [ -f "$work/$CHAT_REL/isa-pkg/index.js" ] || [ "$(cat "$work/$CHAT_REL/residuo/arquivo" 2>/dev/null)" = "resto" ]; then rc=0; else rc=1; fi
check "destino final coerente (promovido ou preservado, nunca corrompido)" $?
if [ "$(id -u)" = "0" ] && [ "$chattr_ok" = "1" ]; then
  printf '%s\n' "$out" | grep -qF "destino $CHAT_REL"; check "ALERTA nomeia o destino inamovível" $?
  [ "$(cat "$work/$CHAT_REL/residuo/arquivo" 2>/dev/null)" = "resto" ]; check "resíduo preservado quando intocável" $?
fi
[ -f "$work/$MOTOR_REL/amqplib/index.js" ]; check "demais workspaces materializados normalmente" $?
printf '%s\n' "$out" | grep -qF "node_modules do host materializado a partir da imagem green ($MOTOR_REL)"; check "log canônico do workspace essencial" $?
chattr -R -i "$work" 2>/dev/null; chmod -R u+rwX "$work" 2>/dev/null; rm -rf "$work"
else
  echo "Caso 5/6: ambiente sem suporte a destino inamovivel (root sem chattr) — resíduos pulados"
fi

# --- Caso 7: raiz saudável + fingerprint do lock correspondente -> preserva --
work="$(run_case healthy-lock-matching)"
out="$(cat "$work/out.log")"
echo "Caso 7 (raiz saudável + fingerprint correspondente ao package-lock):"
if grep -q "docker cp" "$work/docker.log" 2>/dev/null; then rc=1; else rc=0; fi
check "NÃO executou docker cp" $rc
[ "$(cat "$work/node_modules/pacote-sadio/arquivo.js" 2>/dev/null)" = "sentinela" ]; check "conteúdo da raiz preservado" $?
printf '%s\n' "$out" | grep -qF "node_modules do host ja presente (node_modules:"; check "log de preservação da raiz" $?
rm -rf "$work"

# --- Caso 8: fingerprint divergente -> materializa a raiz (deploy-4db941e7) --
work="$(run_case healthy-lock-stale)"
out="$(cat "$work/out.log")"
echo "Caso 8 (raiz com marcador npm mas fingerprint divergente do lock):"
[ "$(cp_count "$work/docker.log")" -eq 1 ]; check "docker cp executado APENAS para a raiz" $?
grep -q "docker cp .*:/app/node_modules/." "$work/docker.log" 2>/dev/null; check "cp mirou a raiz" $?
[ -f "$work/node_modules/drizzle-kit/bin/drizzle-kit" ]; check "conteúdo da imagem materializado na raiz" $?
printf '%s\n' "$out" | grep -qF "ALERTA NM: node_modules nao corresponde ao package-lock.json atual"; check "log de fingerprint divergente" $?
[ "$(cat "$work/node_modules/.deploy-lock.sha256" 2>/dev/null)" = "$(sha256sum "$work/package-lock.json" | cut -d' ' -f1)" ]; check "fingerprint da raiz atualizado após materializar" $?
[ "$(cat "$work/$MOTOR_REL/pacote-sadio/arquivo.js" 2>/dev/null)" = "sentinela" ]; check "workspace sem lock próprio preservado" $?
if printf '%s\n' "$out" | grep -q "EXEC_ERROR"; then rc=1; else rc=0; fi
check "função terminou com sucesso" $rc
rm -rf "$work"

# --- Caso 9: lock presente + fingerprint ausente (legado) -> materializa -----
work="$(run_case healthy-lock-nofp)"
out="$(cat "$work/out.log")"
echo "Caso 9 (raiz com marcador npm, lock no checkout, SEM fingerprint):"
[ "$(cp_count "$work/docker.log")" -eq 1 ]; check "docker cp executado APENAS para a raiz" $?
[ -f "$work/node_modules/.deploy-lock.sha256" ]; check "fingerprint gravado após materializar" $?
[ "$(cat "$work/node_modules/.deploy-lock.sha256" 2>/dev/null)" = "$(sha256sum "$work/package-lock.json" | cut -d' ' -f1)" ]; check "fingerprint corresponde ao lock do checkout" $?
rm -rf "$work"

echo "Resultado: $pass ok, $fail falhas"
if [ "$fail" -eq 0 ]; then echo "PASSOU"; else echo "FALHOU" >&2; exit 1; fi
