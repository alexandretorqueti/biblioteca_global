# Evidência — Sonda manual `probe-preflight-reclaim.sh` (M2 --reclaim) contra Docker real

**Data:** 2026-12-23 (16:06–16:07 GMT-3) · **Host:** `ServerIA` (alias mDNS `serveria`, SSH `ssh -o BatchMode=yes serveria`)
**Tarefa:** correção pós-deploy do lote `deploy-c913c9b8` (finding low: `--reclaim` do preflight M2 sem prova de exercício real) — subtarefa 2340/a1
**Escopo:** prova controlada e NÃO-DESTRUTIVA do `--reclaim` do preflight de slots (M2) contra Docker real, sem tocar nas portas/containers dos slots `biblioteca-blue`/`biblioteca-green`.

## O que foi executado

- Sonda [`projects/gerenteagentes/scripts/probe-preflight-reclaim.sh`](../../projects/gerenteagentes/scripts/probe-preflight-reclaim.sh) — **opt-in manual**, nenhum caminho automático a invoca.
- Extrai o **bloco de parsing de flags** (`# >>> preflight-flags (M2) >>>` … `# <<< preflight-flags (M2) <<<`) e a função **`preflight_target_slots()`** (cabeçalho `^preflight_target_slots() {` até `^}`) do `deploy-blue-green.sh` pelos mesmos marcadores/padrões do harness `projects/gerenteagentes/motor-v3/test/deploy-blue-green-preflight-slots.test.ts`.
- Portas-alvo **sintéticas altas** (fora dos slots): `13004` (API) / `13011` (MOTOR) / `15175` (WEB). A sonda aborta antes de qualquer ação se alguma coincidir com {3003, 3004, 3010, 3011, 5174, 5175}.
- Intrusa fake descartável: container `probe-preflight-reclaim-intrusa-<pid>` (imagem local `nginx:latest`, `--pull=never`), label `com.docker.compose.project=probe-preflight-reclaim` (projeto FORA do par blue/green), publicando as três portas sintéticas.
- Driver de preflight: `source` do bloco real de flags (com os posicionais canônicos) + `source` da função extraída, `target=green`, `NEW_PROJECT=biblioteca-green` e `NEW_*_PORT` sintéticas. Um ramo sem flag e outro com `--reclaim` (parseado pelo bloco real → `RECLAIM_SLOTS=1`).

Arquivos provados nos dois lados (sha256 idêntico no host em `/tmp/probe-reclaim-2340` e no worktree 2340/a1):

| Arquivo | sha256 |
|---|---|
| `deploy-blue-green.sh` | `df00d7a8e1a3cfe2956839242e2bb5bac8dccf87087daa351a20f4267fafc14a` |
| `probe-preflight-reclaim.sh` | `043050db34f2c2d34c1b7803e94e97e222ef3acc271ab1f76463a2ce410436f6` |

> Observação: a sonda foi executada a partir de cópia temporária em `/tmp/probe-reclaim-2340/` no host (removida ao final) — o checkout canônico do host não foi tocado.

## Resultado (resumo)

| Ramo | Comando (driver) | rc | Evidência-chave |
|---|---|---|---|
| A — sem `--reclaim` | `driver.sh /probe-repo` (`RECLAIM_SLOTS=0`) | **1** | stderr: `intruso: container probe-preflight-reclaim-intrusa-<pid> (id <id>) projeto=probe-preflight-reclaim porta 13004 criado_em <StartedAt>` (idem 13011/15175) + `FALHA: portas-alvo do slot green (13004/13011/15175) ocupadas por projeto fora do par blue/green: … rode com --reclaim (opt-in manual)`; intrusa permanece `Up` |
| B — com `--reclaim` | `driver.sh --reclaim /probe-repo` (`RECLAIM_SLOTS=1`) | **0** | stdout: `reclaim: parando probe-preflight-reclaim-intrusa-<pid> (projeto probe-preflight-reclaim, porta 13004, criado_em <StartedAt>)` + `portas-alvo do slot green livres para biblioteca-green`; container ausente de `docker ps -a`; portas 13004/13011/15175 livres em `docker ps --filter publish` e `ss -ltn` |
| Não-destrutividade | snapshot `docker ps` do par antes/depois | — | `biblioteca-blue-api-1` e `biblioteca-blue-web-1` (imagem/portas/projeto) idênticos antes e depois; nenhuma mudança em `biblioteca-green` (ausente) |
| Cleanup em falha | `PROBE_FAIL_AFTER_CREATE=1` (falha injetada após criar a intrusa) | **1** | trap EXIT: `cleanup: container probe-preflight-reclaim-intrusa-<pid> removido`; `nenhum artefato da sonda permanece no host` |
| Cleanup pós-execução | verificação no host | — | `docker ps -a` sem nenhum `probe*`; `ss -ltn` sem 13004/13011/15175; `/tmp/probe-reclaim-2340` e `/tmp/probe-preflight-reclaim.*` ausentes |

Divergência real-vs-stub: **nenhuma**. O comportamento no Docker real reproduziu o harness stub (mesmo texto de diagnóstico, `criado_em` = `.State.StartedAt` real, porta liberada após `stop`+`rm`, labels via `com.docker.compose.project`). A única diferença de forma é a linha de sucesso do script (`portas-alvo do slot <t> livres para <projeto>`, sem a lista de portas) — asserção da sonda ajustada ao texto real, sem alterar `deploy-blue-green.sh`.

## Log completo — execução final (rc=0)

```
Warning: Permanently added 'serveria.local' (ED25519) to the list of known hosts.
[probe] sonda manual do preflight (M2) --reclaim — 2026-12-23T16:07:02-03:00 — host=ServerIA
[probe] deploy-blue-green.sh: /tmp/probe-reclaim-2340/deploy-blue-green.sh sha256=df00d7a8e1a3cfe2956839242e2bb5bac8dccf87087daa351a20f4267fafc14a
[probe] portas-alvo da sonda (sintéticas, fora dos slots): API=13004 MOTOR=13011 WEB=15175
[probe] extraídos: flags (23 linhas) e função preflight_target_slots (48 linhas)
[probe] ---- snapshot do par blue/green ANTES ----
biblioteca-blue-api-1|biblioteca-blue-api|0.0.0.0:3010->3010/tcp, [::]:3010->3010/tcp, 0.0.0.0:3003->3001/tcp, [::]:3003->3001/tcp|biblioteca-blue
biblioteca-blue-web-1|biblioteca-blue-web|0.0.0.0:5174->80/tcp, [::]:5174->80/tcp|biblioteca-blue
[probe] ---- criando intrusa fake probe-preflight-reclaim-intrusa-1336770 (imagem nginx:latest, projeto probe-preflight-reclaim) ----
[probe] intrusa criada: probe-preflight-reclaim-intrusa-1336770 criado_em=2026-12-23T19:07:03.04483686Z
[probe] porta 13004 publicada pelo container: 7be353a4f849
[probe] porta 13011 publicada pelo container: 7be353a4f849
[probe] porta 15175 publicada pelo container: 7be353a4f849
[probe] ==== ramo A: SEM --reclaim (esperado rc!=0, diagnóstico nomeado, intrusa intacta) ====
[probe] ---- ramo A stdout ----
[probe][driver] target=green projeto=biblioteca-green portas=13004/13011/15175 RECLAIM_SLOTS=0
[probe] ---- ramo A stderr ----
[deploy-blue-green][preflight] intruso: container probe-preflight-reclaim-intrusa-1336770 (id 7be353a4f849) projeto=probe-preflight-reclaim porta 13004 criado_em 2026-12-23T19:07:03.04483686Z
[deploy-blue-green][preflight] intruso: container probe-preflight-reclaim-intrusa-1336770 (id 7be353a4f849) projeto=probe-preflight-reclaim porta 13011 criado_em 2026-12-23T19:07:03.04483686Z
[deploy-blue-green][preflight] intruso: container probe-preflight-reclaim-intrusa-1336770 (id 7be353a4f849) projeto=probe-preflight-reclaim porta 15175 criado_em 2026-12-23T19:07:03.04483686Z
[deploy-blue-green][preflight] FALHA: portas-alvo do slot green (13004/13011/15175) ocupadas por projeto fora do par blue/green: porta 13004 ocupada por probe-preflight-reclaim-intrusa-1336770; porta 13011 ocupada por probe-preflight-reclaim-intrusa-1336770; porta 15175 ocupada por probe-preflight-reclaim-intrusa-1336770. Libere as vagas ou rode com --reclaim (opt-in manual).
[probe] ---- ramo A rc=1 ----
[probe] ramo A OK: rc=1, diagnóstico nomeado presente, intrusa permanece em execução
[probe] ==== ramo B: COM --reclaim (esperado rc=0, intrusa parada+removida, portas livres) ====
[probe] ---- ramo B stdout ----
[probe][driver] target=green projeto=biblioteca-green portas=13004/13011/15175 RECLAIM_SLOTS=1
[deploy-blue-green][preflight] reclaim: parando probe-preflight-reclaim-intrusa-1336770 (projeto probe-preflight-reclaim, porta 13004, criado_em 2026-12-23T19:07:03.04483686Z)
[deploy-blue-green][preflight] portas-alvo do slot green livres para biblioteca-green
[probe] ---- ramo B stderr ----
[probe] ---- ramo B rc=0 ----
[probe] ramo B: container probe-preflight-reclaim-intrusa-1336770 ausente de 'docker ps -a' após o reclaim
[probe] ramo B: portas sintéticas livres (docker ps --filter publish e ss -ltn sem listeners)
[probe]   porta 13004: docker ps=livre ss=livre
[probe]   porta 13011: docker ps=livre ss=livre
[probe]   porta 15175: docker ps=livre ss=livre
[probe] ---- snapshot do par blue/green DEPOIS ----
biblioteca-blue-api-1|biblioteca-blue-api|0.0.0.0:3010->3010/tcp, [::]:3010->3010/tcp, 0.0.0.0:3003->3001/tcp, [::]:3003->3001/tcp|biblioteca-blue
biblioteca-blue-web-1|biblioteca-blue-web|0.0.0.0:5174->80/tcp, [::]:5174->80/tcp|biblioteca-blue
[probe] não-destrutividade OK: containers do par blue/green idênticos antes/depois (2 linha(s))
[probe] nenhuma porta de slot foi usada: portas da sonda=13004/13011/15175; ports do par={3003 3004 3010 3011 5174 5175}
[probe] ==== SONDA OK: sem --reclaim => rc!=0 com diagnóstico nomeado; com --reclaim => limpeza + rc=0; par intocado ====
[probe] ---- cleanup ----
[probe] cleanup: container probe-preflight-reclaim-intrusa-1336770 já ausente (nada a remover)
[probe] cleanup: diretório temporário /tmp/probe-preflight-reclaim.DtwabC removido
[probe] cleanup: nenhum artefato da sonda permanece no host
```

## Log completo — falha injetada (prova do cleanup com intrusa viva, rc=1)

```
Warning: Permanently added 'serveria.local' (ED25519) to the list of known hosts.
[probe] sonda manual do preflight (M2) --reclaim — 2026-12-23T16:06:58-03:00 — host=ServerIA
[probe] deploy-blue-green.sh: /tmp/probe-reclaim-2340/deploy-blue-green.sh sha256=df00d7a8e1a3cfe2956839242e2bb5bac8dccf87087daa351a20f4267fafc14a
[probe] portas-alvo da sonda (sintéticas, fora dos slots): API=13004 MOTOR=13011 WEB=15175
[probe] extraídos: flags (23 linhas) e função preflight_target_slots (48 linhas)
[probe] ---- snapshot do par blue/green ANTES ----
biblioteca-blue-api-1|biblioteca-blue-api|0.0.0.0:3010->3010/tcp, [::]:3010->3010/tcp, 0.0.0.0:3003->3001/tcp, [::]:3003->3001/tcp|biblioteca-blue
biblioteca-blue-web-1|biblioteca-blue-web|0.0.0.0:5174->80/tcp, [::]:5174->80/tcp|biblioteca-blue
[probe] ---- criando intrusa fake probe-preflight-reclaim-intrusa-1335871 (imagem nginx:latest, projeto probe-preflight-reclaim) ----
[probe] intrusa criada: probe-preflight-reclaim-intrusa-1335871 criado_em=2026-12-23T19:06:59.353813506Z
[probe] porta 13004 publicada pelo container: 2b868c413a37
[probe] porta 13011 publicada pelo container: 2b868c413a37
[probe] porta 15175 publicada pelo container: 2b868c413a37
[probe] ---- cleanup ----
[probe] FALHA: falha injetada (PROBE_FAIL_AFTER_CREATE=1) após a criação da intrusa
[probe] cleanup: container probe-preflight-reclaim-intrusa-1335871 removido
[probe] cleanup: diretório temporário /tmp/probe-preflight-reclaim.Gxg9nI removido
[probe] cleanup: nenhum artefato da sonda permanece no host
```

## Verificação final do host (pós-sonda)

```
$ ssh -o BatchMode=yes serveria 'docker ps -a --format "{{.Names}}|{{.Status}}|{{.Ports}}" | grep -E "probe|biblioteca-(blue|green)"'
biblioteca-blue-web-1|Up 3 hours (healthy)|0.0.0.0:5174->80/tcp, [::]:5174->80/tcp
biblioteca-blue-api-1|Up 3 hours (healthy)|0.0.0.0:3010->3010/tcp, [::]:3010->3010/tcp, 0.0.0.0:3003->3001/tcp, [::]:3003->3001/tcp
$ ... docker ps -a | grep '^probe'      → NENHUM
$ ... ss -ltnH | awk '{print $4}' | grep -E ':(13004|13011|15175)$' → LIVRES
$ ... rm -rf /tmp/probe-reclaim-2340    → staging removido; nenhum /tmp/probe-preflight-reclaim.* presente
```
